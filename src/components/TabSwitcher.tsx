import { Tabs } from '../ui/Tabs/Tabs';

// Page-size underline tabs with "(n)" counts. A thin wrapper over the library
// Tabs, kept for the dogfood barrels that export it by this name.
export function TabSwitcher<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: ReadonlyArray<{
    value: T;
    label: string;
    count?: number;
    disabled?: boolean;
    title?: string;
  }>;
  onChange: (v: T) => void;
}) {
  return <Tabs value={value} options={options} onChange={onChange} size="page" />;
}
