import './temp-root.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { validateConditions } from '../src/solver/smt.mjs';
import { evalCondition } from '../src/solver/check.mjs';

const ENV = {
  symbols: {
    x: { kind: 'int', lo: -100, hi: 100 },
    y: { kind: 'int' },
    z: { kind: 'int' },
    p: { kind: 'bool' },
    q: { kind: 'bool' },
    twice: { kind: 'fun', params: ['int'], sort: 'int' },
    between: { kind: 'fun', params: ['int', 'int', 'int'], sort: 'bool' },
  },
};

const MODEL = { x: 3n, y: 7, z: -2n, p: true, q: false };

function ast(src, env = ENV) {
  const r = validateConditions([src], env);
  assert.equal(r.ok, true, `${src}: ${r.message}`);
  return r.items[0].ast;
}

// Function bodies are built through the same validator: wrap an int body in (= body 0) and take the left side.
const PRELUDE = {
  twice: {
    params: ['a'],
    body: ast('(= (* 2 a) 0)', { symbols: { a: { kind: 'int' } } }).args[0],
  },
  between: {
    params: ['v', 'lo', 'hi'],
    body: ast('(and (<= lo v) (<= v hi))', { symbols: { v: { kind: 'int' }, lo: { kind: 'int' }, hi: { kind: 'int' } } }),
  },
};

const ev = (src, model = MODEL) => evalCondition(ast(src), model, PRELUDE);

const CASES = [
  ['(and p (> y x))', true],
  ['(and p q)', false],
  ['(or q (< y x))', false],
  ['(or q p)', true],
  ['(not q)', true],
  ['(=> q (< y 0))', true],
  ['(=> p q)', false],
  ['(= (+ x 4) y)', true],
  ['(= x y z)', false],
  ['(distinct x y z)', true],
  ['(distinct x 3)', false],
  ['(< z x)', true],
  ['(<= x 3)', true],
  ['(> z 0)', false],
  ['(>= y 7)', true],
  ['(= (+ x y z) 8)', true],
  ['(= (- y x z) 6)', true],
  ['(= (* 3 x) 9)', true],
  ['(= (- z) 2)', true],
  ['(= (- 5) (- x 8))', true],
  ['(= (ite p (ite q 1 (+ x 10)) 0) 13)', true],
  ['(ite (> x 0) (ite q false p) q)', true],
  ['(= p true)', true],
  ['(= (twice y) 14)', true],
  ['(between x z y)', true],
  ['(between (twice y) z y)', false],
];

for (const [src, want] of CASES) {
  test(`evalCondition ${src} -> ${want}`, () => {
    assert.equal(ev(src), want);
  });
}

test('evalCondition is exact on large integers (BigInt, no float rounding)', () => {
  const big = 9007199254740993n; // 2^53 + 1, not representable as a double
  assert.equal(ev('(= (+ x 1) y)', { ...MODEL, x: big, y: big + 1n }), true);
  assert.equal(ev('(> (+ x 1) x)', { ...MODEL, x: big }), true);
});

test('evalCondition throws on a symbol missing from the model', () => {
  const { y, ...noY } = MODEL;
  void y;
  assert.throws(() => ev('(> y 0)', noY), /symbol y has no value/);
});

test('evalCondition throws on a function missing from the prelude', () => {
  assert.throws(() => evalCondition(ast('(= (twice x) 6)'), MODEL, {}), /function twice has no definition/);
  assert.throws(() => evalCondition(ast('(= (twice x) 6)'), MODEL), /function twice has no definition/);
});

test('evalCondition refuses a non-integer number in the model', () => {
  assert.throws(() => ev('(> x 0)', { ...MODEL, x: 1.5 }), /not a safe whole number/);
});

test('a prelude parameter shadows a model symbol of the same name', () => {
  const prelude = { twice: { params: ['x'], body: ast('(= (* 2 x) 0)').args[0] } };
  assert.equal(evalCondition(ast('(= (twice y) 14)'), MODEL, prelude), true);
});
