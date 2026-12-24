import type { ComponentDefinition } from '../../types/designSystem';

export { componentPackage } from '../../../backend/lib/packageExports';

/** The component a catalog row's Edit action works on. */
export interface ComponentTarget {
  /** The component's name in the code, such as `AuthNotice`. Used to find its source. */
  name: string;
  /** The catalog label, such as "Auth notice". Shown to the user only. */
  label: string;
}

/**
 * The component a catalog row's Edit action works on. The source search uses
 * the tag name, because a label such as "Auth notice" does not appear in the
 * code.
 */
export function componentTarget(c: Pick<ComponentDefinition, 'tagName' | 'label'>): ComponentTarget {
  return { name: c.tagName, label: c.label || c.tagName };
}

