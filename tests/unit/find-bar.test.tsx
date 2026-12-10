// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { findAll, highlightRanges } from '../../src/viewers/find/text-search';
import { FindBar } from '../../src/viewers/find/FindBar';
import { useFindShortcut } from '../../src/viewers/find/useFindShortcut';

function mount(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    rerender(next: React.ReactElement) {
      act(() => {
        root.render(next);
      });
    },
    unmount() {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function ShortcutHost(props: {
  active: boolean;
  open: () => void;
  onNext?: () => void;
  onPrev?: () => void;
}) {
  useFindShortcut(props.active, props.open, props.onNext, props.onPrev);
  return (
    <div>
      <input aria-label="other-input" />
    </div>
  );
}

describe('text-search', () => {
  it('findAll finds case-insensitive matches by default', () => {
    expect(findAll('Hello hello HELLO', 'hello')).toEqual([
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ]);
  });

  it('findAll respects caseSensitive and wholeWord', () => {
    expect(findAll('cat scatter Cat', 'cat', { caseSensitive: true })).toEqual([
      { start: 0, end: 3 },
      { start: 5, end: 8 },
    ]);
    expect(findAll('cat scatter Cat', 'cat', { wholeWord: true })).toEqual([
      { start: 0, end: 3 },
      { start: 12, end: 15 },
    ]);
  });

  it('findAll returns empty for empty query and caps at 10,000 hits', () => {
    expect(findAll('abc', '')).toEqual([]);
    const many = 'a'.repeat(10500);
    expect(findAll(many, 'a')).toHaveLength(10000);
  });

  it('highlightRanges wraps hits, marks current, skips script/style, and clears cleanly', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Alpha beta alpha</p><style>.alpha{}</style><script>const alpha=1;</script>';
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

    const res = highlightRanges(root, 'alpha', { currentIndex: 1 });
    expect(res.marks).toHaveLength(2);
    expect(res.marks[0]?.classList.contains('uv-find-hit')).toBe(true);
    expect(res.marks[0]?.classList.contains('uv-find-current')).toBe(false);
    expect(res.marks[1]?.classList.contains('uv-find-current')).toBe(true);
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    res.clear();
    expect(root.querySelectorAll('mark')).toHaveLength(0);
    expect(root.querySelector('p')?.textContent).toBe('Alpha beta alpha');
  });
});

describe('FindBar', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('returns null when closed', () => {
    const view = mount(
      <FindBar
        open={false}
        total={0}
        index={0}
        onQuery={vi.fn()}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(view.container.firstChild).toBeNull();
    view.unmount();
  });

  it('renders count, debounces query 150ms, and handles Enter / Shift+Enter / Esc', () => {
    const onQuery = vi.fn();
    const onNext = vi.fn();
    const onPrev = vi.fn();
    const onClose = vi.fn();

    const view = mount(
      <FindBar
        open={true}
        total={17}
        index={2}
        onQuery={onQuery}
        onNext={onNext}
        onPrev={onPrev}
        onClose={onClose}
      />,
    );

    expect(view.container.textContent).toContain('3 of 17');

    const input = view.container.querySelector('input[aria-label="Find"]') as HTMLInputElement;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, 'hello');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onQuery).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(onQuery).toHaveBeenCalledWith('hello', { caseSensitive: false, wholeWord: false });

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onNext).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    });
    expect(onPrev).toHaveBeenCalledTimes(1);

    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it('toggles caseSensitive and wholeWord buttons', () => {
    const onQuery = vi.fn();
    const view = mount(
      <FindBar
        open={true}
        total={null}
        index={0}
        onQuery={onQuery}
        onNext={vi.fn()}
        onPrev={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(view.container.textContent).toContain('Searching…');

    const caseBtn = view.container.querySelector('button[aria-label="Match case"]') as HTMLButtonElement;
    const wordBtn = view.container.querySelector('button[aria-label="Whole word"]') as HTMLButtonElement;

    act(() => {
      caseBtn.click();
    });
    expect(onQuery).toHaveBeenLastCalledWith('', { caseSensitive: true, wholeWord: false });

    act(() => {
      wordBtn.click();
    });
    expect(onQuery).toHaveBeenLastCalledWith('', { caseSensitive: true, wholeWord: true });

    view.unmount();
  });
});

describe('useFindShortcut', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('opens on Ctrl+F when active and not in input, and handles F3 / Shift+F3', () => {
    const open = vi.fn();
    const onNext = vi.fn();
    const onPrev = vi.fn();

    const view = mount(<ShortcutHost active={true} open={open} onNext={onNext} onPrev={onPrev} />);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    });
    expect(open).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', bubbles: true }));
    });
    expect(onNext).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F3', shiftKey: true, bubbles: true }));
    });
    expect(onPrev).toHaveBeenCalledTimes(1);

    const input = view.container.querySelector('input[aria-label="other-input"]') as HTMLInputElement;
    input.focus();
    act(() => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    });
    expect(open).toHaveBeenCalledTimes(1);

    view.rerender(<ShortcutHost active={false} open={open} onNext={onNext} onPrev={onPrev} />);
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true }));
    });
    expect(open).toHaveBeenCalledTimes(1);

    view.unmount();
  });
});
