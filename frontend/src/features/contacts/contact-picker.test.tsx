// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ContactPicker } from './contact-picker';
import { useContacts } from './queries';

vi.mock('./queries', () => ({ useContacts: vi.fn() }));

beforeAll(() => {
  if (!('ResizeObserver' in globalThis)) {
    class ResizeObserverStub {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  }
  if (!window.HTMLElement.prototype.hasPointerCapture) window.HTMLElement.prototype.hasPointerCapture = () => false;
  if (!window.HTMLElement.prototype.setPointerCapture) window.HTMLElement.prototype.setPointerCapture = () => {};
  if (!window.HTMLElement.prototype.releasePointerCapture) window.HTMLElement.prototype.releasePointerCapture = () => {};
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.mocked(useContacts).mockReturnValue({
    data: {
      data: [
        { id: 'contact-1', name: 'Ana Souza', phone: '5511999999999', avatarUrl: 'https://example.com/ana.png' },
        { id: 'contact-2', name: 'Bruno Lima', phone: '5511888888888', avatarUrl: null },
      ],
    },
    isPending: false,
    isFetching: false,
    isError: false,
    refetch: vi.fn(),
  } as never);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('ContactPicker', () => {
  it('allows wheel and touch scrolling in both directions inside a dialog', () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Detalhe do pedido</DialogTitle>
          <ContactPicker value="" onValueChange={vi.fn()} />
        </DialogContent>
      </Dialog>,
    );
    fireEvent.click(screen.getByRole('combobox'));

    const list = screen.getByRole('listbox');
    const option = within(list).getByRole('option', { name: /Ana Souza/ });
    list.style.overflowY = 'auto';
    Object.defineProperties(list, { clientHeight: { value: 100 }, scrollHeight: { value: 300 } });
    list.scrollTop = 50;

    expect(fireEvent.wheel(option, { deltaY: 40 })).toBe(true);
    expect(fireEvent.wheel(option, { deltaY: -40 })).toBe(true);

    const touchAt = (clientY: number) => ({
      touches: [{ clientX: 20, clientY }],
      changedTouches: [{ clientX: 20, clientY }],
    });
    fireEvent.touchStart(option, touchAt(80));
    expect(fireEvent.touchMove(option, touchAt(40))).toBe(true);
    fireEvent.touchStart(option, touchAt(40));
    expect(fireEvent.touchMove(option, touchAt(80))).toBe(true);
  });

  it('shows available profile photos and falls back to initials', () => {
    vi.spyOn(window, 'Image').mockImplementation(function () {
      const image = document.createElement('img');
      Object.defineProperties(image, { complete: { value: true }, naturalWidth: { value: 32 } });
      return image;
    });
    render(<ContactPicker value="" onValueChange={vi.fn()} showAvatars />);

    fireEvent.click(screen.getByRole('combobox'));

    const ana = screen.getByRole('option', { name: /^Ana Souza\s*5511999999999$/ });
    expect(within(ana).getByRole('img', { hidden: true }).getAttribute('src')).toBe('https://example.com/ana.png');
    const bruno = screen.getByRole('option', { name: /^Bruno Lima\s*5511888888888$/ });
    expect(within(bruno).getByText('BL')).toBeTruthy();
  });

  it('filters visible contacts while the user types and selects a result', () => {
    const onValueChange = vi.fn();
    render(<ContactPicker value="" onValueChange={onValueChange} />);

    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.change(screen.getByLabelText('Buscar por nome ou telefone'), { target: { value: 'Ana' } });

    expect(screen.getByText('Ana Souza')).toBeTruthy();
    expect(screen.queryByText('Bruno Lima')).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: /Ana Souza/ }));
    expect(onValueChange).toHaveBeenCalledWith('contact-1');
  });

  it('normalizes a formatted phone before querying the API', async () => {
    vi.useFakeTimers();
    render(<ContactPicker value="" onValueChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.change(screen.getByLabelText('Buscar por nome ou telefone'), { target: { value: '(55) 11 99999-9999' } });

    await act(async () => { await vi.advanceTimersByTimeAsync(250); });

    expect(vi.mocked(useContacts)).toHaveBeenLastCalledWith(expect.objectContaining({ search: '5511999999999' }));
  });
});
