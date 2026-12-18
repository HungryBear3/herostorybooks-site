import test from 'node:test';
import assert from 'node:assert/strict';
import {withBrowser} from './helpers/analytics-browser-fixture.ts';
import {analyticsAllowed, choice, choiceKey, saveChoice, syncChoice} from '../src/lib/analytics-consent.ts';

test('failed withdrawal cannot be undone by storage synchronization of stale consent', async () => {
  await withBrowser({href:'https://hsb.invalid/',now:1800000000000}, f => {
    assert.equal(saveChoice('yes'),true);
    const set = f.win.localStorage.setItem;
    f.win.localStorage.setItem = () => { throw new Error('storage blocked'); };
    try {
      assert.equal(saveChoice('no'),false);
      assert.equal(f.local.get(choiceKey),'yes');
      assert.equal(analyticsAllowed(),false);
      assert.equal(syncChoice(),'no', 'stale persisted yes must not override failed local withdrawal');
      assert.equal(analyticsAllowed(),false);
    } finally {
      f.win.localStorage.setItem = set;
      saveChoice('yes');
    }
  });
});

test('failed grant remains off across synchronization until an explicit successful choice', async () => {
  await withBrowser({href:'https://hsb.invalid/',now:1800000000000}, f => {
    const set = f.win.localStorage.setItem;
    f.win.localStorage.setItem = () => { throw new Error('storage blocked'); };
    try {
      assert.equal(saveChoice('yes'),false);
      assert.equal(syncChoice(),'no');
      assert.equal(analyticsAllowed(),false);
    } finally { f.win.localStorage.setItem = set; }
    assert.equal(saveChoice('yes'),true);
    assert.equal(choice(),'yes');
    f.local.set(choiceKey,'no');
    assert.equal(syncChoice(),'no');
    f.local.set(choiceKey,'yes');
    assert.equal(syncChoice(),'yes');
  });
});