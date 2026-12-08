// Bundle entry for the built-in shadcn design system. Built by
// `vite.shadcn-bundle.config.ts` into `public/builtin-bundles/shadcn.{js,css}`,
// which is registered against the `shadcn` host slug in
// `src/adapters/hostModules.tsx` (bundleUrl + bundleCssUrl) and referenced
// from the YAML in `convex/builtin/shadcn.ts` via `source.host: shadcn`.
// Externals are React + the four shared runtime helpers (CVA, Slot, clsx,
// tailwind-merge) — those resolve via the iframe importmap to singleton
// instances. Everything else (Radix primitives, lucide icons, the
// precompiled brand CSS) is bundled inline so the artifact is self-contained.
import * as React from 'react';
import * as LucideIcons from 'lucide-react';
import './../../index-shadcn.css';

export { Button } from './button';
export { Input } from './input';
export { Label } from './label';
export {
  Card,
  CardHeader,
  CardFooter,
  CardTitle,
  CardAction,
  CardDescription,
  CardContent,
} from './card';
export { Badge } from './badge';
export { Separator } from './separator';
export { RadioGroup, RadioGroupItem } from './radio-group';
export { Checkbox } from './checkbox';
export { Alert, AlertTitle, AlertDescription } from './alert';
export { Progress } from './progress';
export { Textarea } from './textarea';
export { Skeleton } from './skeleton';
export { AspectRatio } from './aspect-ratio';
export { Switch } from './switch';
export { Slider } from './slider';
export { Toggle, toggleVariants } from './toggle';
export { ToggleGroup, ToggleGroupItem } from './toggle-group';
export { Avatar, AvatarImage, AvatarFallback } from './avatar';
export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption,
} from './table';
export {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
  BreadcrumbEllipsis,
} from './breadcrumb';
export {
  Pagination,
  PaginationContent,
  PaginationLink,
  PaginationItem,
  PaginationPrevious,
  PaginationNext,
  PaginationEllipsis,
} from './pagination';
export { Tabs, TabsList, TabsTrigger, TabsContent } from './tabs';
export { Accordion, AccordionItem, AccordionTrigger, AccordionContent } from './accordion';
export { Collapsible, CollapsibleTrigger, CollapsibleContent } from './collapsible';
export { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from './tooltip';
export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor } from './popover';
export { HoverCard, HoverCardTrigger, HoverCardContent } from './hover-card';
export { ScrollArea, ScrollBar } from './scroll-area';
export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogTrigger,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
} from './dialog';
export {
  Sheet,
  SheetPortal,
  SheetOverlay,
  SheetTrigger,
  SheetClose,
  SheetContent,
  SheetHeader,
  SheetFooter,
  SheetTitle,
  SheetDescription,
} from './sheet';
export {
  AlertDialog,
  AlertDialogPortal,
  AlertDialogOverlay,
  AlertDialogTrigger,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogFooter,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogAction,
  AlertDialogCancel,
} from './alert-dialog';
export {
  Select,
  SelectGroup,
  SelectValue,
  SelectTrigger,
  SelectContent,
  SelectLabel,
  SelectItem,
  SelectSeparator,
  SelectScrollUpButton,
  SelectScrollDownButton,
} from './select';
export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuGroup,
  DropdownMenuPortal,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuRadioGroup,
} from './dropdown-menu';
export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuPortal,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
} from './context-menu';

// Re-export every Lucide icon as a top-level binding so YAML snippets can
// reference them by bare name (`<Heart />`) — preserves the spread behaviour
// of the previous `host:shadcn` registration. Also exposed under the
// `Lucide` namespace for `<Lucide.Heart />` style usage.
export * from 'lucide-react';
export const Lucide = LucideIcons;

// Wrap the rendered content with the `.shadcn-root.dark` selectors that the
// brand-polish CSS keys off. Hardcoded dark to match the previous host
// implementation; users can swap in their own provider if they want
// light-mode shadcn.
export const ThemeRoot: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="shadcn-root dark min-h-full p-6">{children}</div>
);
