// Statecraft's component library. The app, the marketing site and the dogfood
// design system (repo-root statecraft.yaml) all build from these exports.
// Consumers compose components: no CSS imports, no class names.
// See `ARCHITECTURE.md`.
//
// UiRoot is not exported here: it is the frame (build.frame -> Root/Frame.tsx)
// and the app's entry points import it from ./Root/Root directly.

export { Stack, Row } from './Stack/Stack'
export { Text, Heading, Eyebrow } from './Text/Text'
export { Button, IconButton } from './Button/Button'
export { Field, FieldLabel, Input, Textarea, Select, Checkbox } from './Field/Field'
export { Card } from './Card/Card'
export { Badge, CountBadge } from './Badge/Badge'
export { Callout, ErrorBlock } from './Callout/Callout'
export { StatusStrip } from './StatusStrip/StatusStrip'
export { Modal } from './Modal/Modal'
export { MenuPanel, MenuItem, MenuLabel, MenuSeparator } from './Menu/Menu'
export { Tabs, TabStrip, TabLinks, TabLink } from './Tabs/Tabs'
export { Page, PageHeader, RunHeader, SectionHeader, SettingsSection, Divider } from './Page/Page'
export { Spinner, Spinning, Pulse } from './Spinner/Spinner'
export { Kbd } from './Kbd/Kbd'
export { Avatar } from './Avatar/Avatar'
export { Table, TableRow, TableCell } from './Table/Table'
export { Tag, StatusDot, StatusIcon } from './Tag/Tag'
export { ActionMenu } from './ActionMenu/ActionMenu'
export { CopyField } from './CopyField/CopyField'
export { IconTile } from './IconTile/IconTile'
export { Icon } from './Icon/Icon'
export { KeyValueGrid } from './KeyValueGrid/KeyValueGrid'
export { StatusGrid, StatusCell } from './StatusGrid/StatusGrid'
export { GroupedList, GroupedRow } from './GroupedList/GroupedList'
export { CodeBlock } from './CodeBlock/CodeBlock'
export { Disclosure } from './Disclosure/Disclosure'
export { List, ListItem } from './List/List'
export { SegmentedControl } from './SegmentedControl/SegmentedControl'
export { Band } from './Band/Band'
export { Popover, PopoverSurface, PopoverClose } from './Popover/Popover'
export { TextLink } from './TextLink/TextLink'
export { ListRow } from './ListRow/ListRow'
export { TopBar, ShellLogo, ShellNavBar, AccountAvatar, WorkspaceChip } from './Shell/Shell'

// Editor chrome
export {
  FloatingWindowFrame, DockBar, DockButton, DockItem, DockAddButton, DockDivider,
  StatusToolbarFrame, ToolbarButton, ZoomControl, DetailsCardFrame,
} from './Editor/Editor'
// Editor panels
export {
  PanelHeader, PanelArea, DetailsSection, StateChip, TreeRow, PaletteTile,
  ShortcutSheet, ShortcutGroup, ShortcutRow,
} from './Editor/Panels'
// Inspector
export {
  InspectorWindow, InspectorPanel, InspectorHeader, InspectorSectionHeader, PropertyRow, PropertyGroup,
  InspectorInput, ColorSwatch, TokenChip, OptionChips, IconToggleGroup, BreakpointTabs,
} from './Inspector/Inspector'
// Chat, comments and presence
export { ChatMessage, ChatStatus, ChatThought, ChatToolCall, ChatBar } from './Chat/Chat'
export { CommentCard, CommentEntry, CommentMarker } from './Chat/Comment'
export { PresenceStack, PresenceAvatar } from './Chat/Presence'

export type { Space, FontSize, FontWeight, Tone, Length } from './tokens'
export type { StackProps } from './Stack/Stack'
export type { TextProps, HeadingProps } from './Text/Text'
export type { ButtonProps, ButtonVariant, IconButtonProps } from './Button/Button'
export type { CardProps } from './Card/Card'
export type { BadgeTone } from './Badge/Badge'
export type { TabOption } from './Tabs/Tabs'
export type { Action } from './ActionMenu/ActionMenu'

// Agent runs and first use
export { OptionCard } from './Run/OptionCard'
export { RunCard } from './Run/RunCard'
export { RunProgress } from './Run/RunProgress'
export { Elapsed } from './Run/Elapsed'
export { ActivityLog } from './Run/ActivityLog'
export { Composer } from './Run/Composer'
export { Notice } from './Run/Notice'
export { FirstUseStep, ChoiceRow, ChoiceNote, FolderPath } from './FirstUse/FirstUse'
export type { ImportPhase, ImportPhaseState } from './Run/RunProgress'
export type { RunCardProps, RunFact, RunStatusTone } from './Run/RunCard'
export type { ActivityEntry, ActivityLogProps } from './Run/ActivityLog'
export type { NoticeTone } from './Run/Notice'
export type { IconName } from './Icon/Icon'
export type { StatusIconStatus } from './Tag/Tag'
export type { KeyValueItem } from './KeyValueGrid/KeyValueGrid'
export type { StatusCellProps } from './StatusGrid/StatusGrid'
export type { GroupedRowProps } from './GroupedList/GroupedList'
