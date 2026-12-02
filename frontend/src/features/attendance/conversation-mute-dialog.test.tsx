// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConversationMuteDialog } from './conversation-mute-dialog';

afterEach(cleanup);

it('offers all three mute durations and confirms the selected one', () => {
  const onConfirm = vi.fn();
  render(<ConversationMuteDialog name="Ana" pending={false} onConfirm={onConfirm} onCancel={vi.fn()} />);
  expect(screen.getByRole('radio', { name: '8 horas', checked: true })).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'Sempre' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: '1 semana' }));
  fireEvent.click(screen.getByRole('button', { name: 'Silenciar' }));
  expect(onConfirm).toHaveBeenCalledExactlyOnceWith('ONE_WEEK');
});
