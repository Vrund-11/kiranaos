import { describe, expect, it } from 'vitest';
import { cn } from './index.js';

describe('@kiranaos/ui', () => {
  it('merges Tailwind classes cleanly via cn()', () => {
    const isHidden = false as boolean;
    expect(cn('px-2 py-1 text-sm', 'px-4', isHidden && 'hidden', undefined)).toBe(
      'py-1 text-sm px-4',
    );
  });
});
