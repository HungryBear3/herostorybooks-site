import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
const hero=readFileSync('src/components/editorial-site.tsx','utf8').split('function HeroSection')[1].split('<aside')[0];
test('homepage offers story choice before notices and a real sample page',()=>{
 assert.ok(hero.includes('Choose a story'));
 for(const direction of ['dragon','space','dinosaur','ocean']) assert.ok(hero.includes(`'/checkout?format=premium&direction=${direction}'`));
 assert.ok(hero.includes('kindDragonSample.pages[0].image'));
 assert.ok(existsSync('public/assets/kind-dragon-v5/01-scale-in-the-creek.jpg'));
});