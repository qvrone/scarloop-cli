import { b } from "./b.js";
export function over(a: string): void;
export function over(a: any) { for (let i = 0; i < 1; i++) { var inLoop = i; } }
export default class Main {}
export abstract class Base {}
declare global { interface Window { q: number } }
declare module "m" { export function inMod(): void; const hidden: 1; }
namespace NS { export const nsConst = 1; function nsFn() {} }
export const enum CE { a }
const { destructured } = b; const [arr] = [1];
export const arrow = () => { const nested = 1; return nested; };
const klass = class Named {};
function* gen() {}
switch (1) { case 1: let inCase = 1; }
export type Alias<T> = T[];
