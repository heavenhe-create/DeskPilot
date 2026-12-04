import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installExitGuard } from '../packages/web/src/lib/exitGuard.ts';

function browser() {
  const events = new Map();
  const entries = [null, { existing: 'preserved' }];
  let index = 1;
  const win = {
    location: { href: 'https://deskpilot.example/' },
    answer: false,
    prompts: 0,
    confirm() { this.prompts++; return this.answer; },
    addEventListener(name, fn) { events.set(name, fn); },
    removeEventListener(name, fn) { if (events.get(name) === fn) events.delete(name); },
    emit(name, event = {}) { events.get(name)?.(event); },
    history: {
      get state() { return entries[index]; },
      get length() { return entries.length; },
      pushState(state) { entries.splice(++index); entries.push(state); },
      back() { if (index > 0) { index--; win.emit('popstate'); } },
    },
    get index() { return index; },
  };
  return win;
}

test('cancel Back repeatedly keeps the page and does not grow history', () => {
  const win = browser();
  installExitGuard(win);
  win.history.back();
  win.history.back();
  assert.equal(win.index, 2);
  assert.equal(win.history.length, 3);
  assert.equal(win.prompts, 2);
  assert.equal(win.history.state.existing, 'preserved');
});

test('confirm Back leaves once without a second unload prompt', () => {
  const win = browser();
  installExitGuard(win);
  win.answer = true;
  win.history.back();
  assert.equal(win.index, 0);
  assert.equal(win.prompts, 1);
  win.emit('beforeunload', { preventDefault() { assert.fail('duplicate prompt'); } });
});

test('refresh/close requests the native confirmation and cleanup removes it', () => {
  const win = browser();
  const dispose = installExitGuard(win);
  let prevented = 0;
  const event = { preventDefault() { prevented++; } };
  win.emit('beforeunload', event);
  assert.equal(prevented, 1);
  assert.equal(event.returnValue, '');
  dispose();
  win.emit('beforeunload', event);
  assert.equal(prevented, 1);
  installExitGuard(win);
  assert.equal(win.history.length, 3);
});

test('pageshow restores protection after back-forward cache restoration', () => {
  const win = browser();
  installExitGuard(win);
  win.answer = true;
  win.history.back();
  win.emit('pageshow');
  win.answer = false;
  win.history.back();
  assert.equal(win.prompts, 2);
});
