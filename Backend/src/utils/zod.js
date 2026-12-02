/**
 * zod, with the default error messages zod 3 used.
 *
 * Validators hand the first issue's message straight to the client, and zod 4
 * reworded every built-in message ("Required" became "Invalid input: expected
 * string, received undefined"). This maps zod 4 issues back to the zod 3 text
 * so the API answers the same. Messages a schema sets itself win over this.
 * Import `z` from here, not from 'zod', so the mapping is always installed.
 */
import { z } from 'zod';

const parsedType = (v) => {
    if (v === undefined) return 'undefined';
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    if (v instanceof Date) return 'date';
    if (v instanceof Map) return 'map';
    if (v instanceof Set) return 'set';
    if (v instanceof Promise) return 'promise';
    if (typeof v === 'number') return Number.isNaN(v) ? 'nan' : 'number';
    return typeof v;
};

const joinValues = (values, sep = ' | ') =>
    values.map((v) => (typeof v === 'string' ? `'${v}'` : v)).join(sep);

const bound = (kind, exact, inclusive) => {
    const [ex, inc, exc] = kind === 'min'
        ? ['exactly', 'at least', 'more than']
        : ['exactly', 'at most', 'less than'];
    return exact ? ex : inclusive ? inc : exc;
};

function v3Message(issue) {
    const { input } = issue;
    switch (issue.code) {
        case 'invalid_type': {
            if (input === undefined) return 'Required';
            if (issue.expected === 'int' && typeof input === 'number') return 'Expected integer, received float';
            // zod 4 rejects Infinity as a non-number; zod 3 only did on .finite().
            if (issue.expected === 'number' && typeof input === 'number' && !Number.isNaN(input)) return 'Number must be finite';
            const expected = issue.expected === 'tuple' ? 'array' : issue.expected;
            return `Expected ${expected}, received ${parsedType(input)}`;
        }
        case 'invalid_value':
            if (issue.values.length === 1) return `Invalid literal value, expected ${JSON.stringify(issue.values[0])}`;
            if (input === undefined) return 'Required';
            if (typeof input !== 'string') return `Expected ${joinValues(issue.values)}, received ${parsedType(input)}`;
            return `Invalid enum value. Expected ${joinValues(issue.values)}, received '${input}'`;
        case 'too_small':
        case 'too_big': {
            const kind = issue.code === 'too_small' ? 'min' : 'max';
            const n = kind === 'min' ? issue.minimum : issue.maximum;
            if (issue.origin === 'array' || issue.origin === 'set') return `Array must contain ${bound(kind, issue.exact, issue.inclusive)} ${n} element(s)`;
            if (issue.origin === 'string') {
                const word = issue.exact ? 'exactly' : issue.inclusive ? (kind === 'min' ? 'at least' : 'at most') : (kind === 'min' ? 'over' : 'under');
                return `String must contain ${word} ${n} character(s)`;
            }
            if (issue.origin === 'number' || issue.origin === 'bigint' || issue.origin === 'int') {
                const word = kind === 'min'
                    ? (issue.exact ? 'exactly equal to' : issue.inclusive ? 'greater than or equal to' : 'greater than')
                    : (issue.exact ? 'exactly' : issue.inclusive ? 'less than or equal to' : 'less than');
                return `Number must be ${word} ${n}`;
            }
            return 'Invalid input';
        }
        case 'invalid_format':
            if (issue.format === 'regex') return 'Invalid';
            if (issue.format === 'starts_with') return `Invalid input: must start with "${issue.prefix}"`;
            if (issue.format === 'ends_with') return `Invalid input: must end with "${issue.suffix}"`;
            if (issue.format === 'includes') return `Invalid input: must include "${issue.includes}"`;
            return `Invalid ${issue.format}`;
        case 'not_multiple_of':
            return `Number must be a multiple of ${issue.divisor}`;
        case 'unrecognized_keys':
            return `Unrecognized key(s) in object: ${joinValues(issue.keys, ', ')}`;
        case 'invalid_union':
        case 'custom':
            return 'Invalid input';
        default:
            return undefined;
    }
}

z.config({ customError: v3Message });

export { z };
