/**
 * @vitest-environment jsdom
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { h, render } from 'preact';
import { AuthScreen } from '../src/ui/Auth';

// Preact schedules effects on requestAnimationFrame; a plain microtask tick
// is not enough for them to flush in jsdom.
const tick = () => new Promise<void>((r) => setTimeout(r, 50));

function setInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

describe('AuthScreen', () => {
  it('rejects a malformed email and a short password before calling the provider', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    render(h(AuthScreen, null), root);
    await tick();

    const [email, password] = [...root.querySelectorAll('input')] as HTMLInputElement[];
    expect(email.type).toBe('email');
    expect(password.type).toBe('password');

    setInput(email, 'not-an-email');
    setInput(password, '123456');
    await tick();
    root.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('Enter a valid email address.');

    setInput(email, 'a@example.com');
    setInput(password, '123');
    await tick();
    root.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    expect(root.querySelector('[role="alert"]')?.textContent).toBe('Password must be at least 6 characters.');

    render(null, root);
    root.remove();
  });
});
