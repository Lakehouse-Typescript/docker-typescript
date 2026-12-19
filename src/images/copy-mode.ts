export type CopyMode = number | string;

type ModeStep = { kind: 'add' | 'remove' | 'conditional'; bits: number }
  | { kind: 'copy'; source: number; targets: number; operator: string };

function symbolicSteps(value: string): ModeStep[] {
  const steps: ModeStep[] = [];
  const add = (operator: string, who: number, bits: number): void => {
    const mask = who || 0o6777;
    if (operator === '=') {steps.push({ kind: 'remove', bits: mask });}
    steps.push({ kind: operator === '-' ? 'remove' : 'add', bits: mask & bits });
  };
  for (const clause of value.split(',')) {
    const match = /^([ugoa]*)([+=-][rwxXstugo+=-]*)$/.exec(clause);
    if (!match) {throw new Error('Invalid copy mode');}
    let who = 0;
    for (const letter of match[1]!) {
      who |= letter === 'u' ? 0o4700 : letter === 'g' ? 0o2070 : letter === 'o' ? 0o0007 : 0o6777;
    }
    const operations = match[2]!.match(/[+=-][rwxXstugo]*/g)!;
    for (const operation of operations) {
      who &= ~0o1000;
      const operator = operation[0]!;
      let bits = 0;
      let conditional = 0;
      let changed = false;
      const flush = (beforeCopy = false): void => {
        if (bits || (!beforeCopy && !changed && operator === '=')) {add(operator, who, bits);}
        if (conditional) {steps.push({ kind: 'conditional', bits: (who || 0o6777) & conditional });}
        bits = conditional = 0;
      };
      for (const letter of operation.slice(1)) {
        if (letter === 'r') {bits |= 0o444;}
        else if (letter === 'w') {bits |= 0o222;}
        else if (letter === 'x') {bits |= 0o111;}
        else if (letter === 'X') {
          if (operator === '-') {bits |= 0o111;} else {conditional |= 0o111;}
        } else if (letter === 's') {
          if (!who || (who & ~0o7)) {bits |= 0o6000;}
        } else if (letter === 't') {
          if (!who || (who & ~0o7)) {who |= 0o1000; bits |= 0o1000;}
        } else {
          if (bits || conditional) {flush(true);}
          const source = letter === 'u' ? 6 : letter === 'g' ? 3 : 0;
          steps.push({ kind: 'copy', source, targets: who || 0o777, operator });
          changed = true;
        }
      }
      flush();
    }
  }
  return steps;
}

export function parseCopyMode(value: string): CopyMode {
  if (/^[0-9]/.test(value)) {
    if (!/^[0-7]+$/.test(value)) {throw new Error('Invalid copy mode');}
    const mode = Number.parseInt(value, 8);
    if (!Number.isSafeInteger(mode) || mode > 0o7777) {throw new Error('Invalid copy mode');}
    return mode;
  }
  symbolicSteps(value);
  return value;
}

export function applyCopyMode(mode: CopyMode | undefined, original: number, directory: boolean): number {
  if (mode === undefined || mode === -1) {return original & 0o7777;}
  if (typeof mode === 'number') {return mode & 0o7777;}
  if (/^[0-9]/.test(mode)) {return parseCopyMode(mode) as number;}
  let result = original & 0o7777;
  for (const step of symbolicSteps(mode)) {
    if (step.kind === 'copy') {
      const value = (result >> step.source) & 7;
      for (const shift of [6, 3, 0]) {
        if (!(step.targets & (7 << shift))) {continue;}
        if (step.operator === '=') {result &= ~(7 << shift);}
        if (step.operator === '-') {result &= ~(value << shift);} else {result |= value << shift;}
      }
    } else if (step.kind === 'remove') {result &= ~step.bits;}
    else if (step.kind === 'add' || directory || (original & 0o111)) {result |= step.bits;}
  }
  return result & 0o7777;
}
