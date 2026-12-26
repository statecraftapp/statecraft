// Design-system metadata for every public component in src/ui. The dogfood
// manifest (repo-root statecraft.yaml) is generated from this file by
// scripts/generate-ui-manifest.ts, and `npm run check-ui-manifest` fails when
// the YAML is stale or a barrel export has no entry here.
//
// Pure data: no component imports, so the generator runs under tsx without a
// CSS loader.

export type PropMeta = {
  name: string
  type: 'string' | 'number' | 'boolean' | 'expression'
  label: string
  group?: 'layout' | 'typography' | 'appearance' | 'content' | 'state'
  options?: Array<{ label: string; value: string | number | boolean }>
  defaultValue?: string | number | boolean
}

export type ComponentMeta = {
  name: string
  label: string
  category: string
  snippet: string
  description: string
  usage?: string
  props?: PropMeta[]
}

const opts = (...values: Array<string | number>) =>
  values.map((v) => ({ label: String(v), value: v }))

const SPACE = opts(0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 6, 7, 8, 10, 12, 16)
const SIZES = opts('3xs', '2xs', 'xs', 'sm', 'base', 'md', 'lg', 'xl', '2xl', '3xl')
const TONES = opts('primary', 'strong', 'secondary', 'tertiary', 'accent', 'error', 'success', 'warning')
const WEIGHTS = opts('regular', 'medium', 'semibold', 'bold')

const gap: PropMeta = { name: 'gap', type: 'number', label: 'Gap', group: 'layout', options: SPACE }
const align: PropMeta = { name: 'align', type: 'string', label: 'Align', group: 'layout', options: opts('start', 'center', 'end', 'stretch', 'baseline') }
const justify: PropMeta = { name: 'justify', type: 'string', label: 'Justify', group: 'layout', options: opts('start', 'center', 'end', 'between', 'around') }
const padding: PropMeta = { name: 'padding', type: 'number', label: 'Padding', group: 'layout', options: SPACE }
const children: PropMeta = { name: 'children', type: 'expression', label: 'Content', group: 'content' }
const disabled: PropMeta = { name: 'disabled', type: 'boolean', label: 'Disabled', group: 'state' }

export const components: ComponentMeta[] = [
  // Layout
  {
    name: 'Stack', label: 'Stack', category: 'Layout',
    snippet: '<Stack gap={3}><Text>First</Text><Text>Second</Text></Stack>',
    description: 'Vertical flex layout on the spacing scale.',
    usage: 'Use for any vertical arrangement. Set spacing with `gap`, never with margins on the children.',
    props: [gap, align, justify, padding, { name: 'grow', type: 'boolean', label: 'Grow', group: 'layout' }, children],
  },
  {
    name: 'Row', label: 'Row', category: 'Layout',
    snippet: '<Row gap={2}><Button>Cancel</Button><Button variant="primary">Save</Button></Row>',
    description: 'Horizontal flex layout, vertically centred by default.',
    usage: '`collapse` stacks the row vertically below 768px.',
    props: [gap, align, justify, { name: 'wrap', type: 'boolean', label: 'Wrap', group: 'layout' }, { name: 'collapse', type: 'boolean', label: 'Stack on narrow screens', group: 'layout' }, children],
  },
  {
    name: 'Page', label: 'Page', category: 'Layout',
    snippet: '<Page><PageHeader title="Members" description="Invite people to this workspace." /></Page>',
    description: 'Centred admin-page column with responsive padding.',
    props: [{ name: 'width', type: 'string', label: 'Width', group: 'layout', options: opts('regular', 'narrow') }, children],
  },
  {
    name: 'PageHeader', label: 'Page header', category: 'Layout',
    snippet: '<PageHeader title="Design systems" description="Bundled colours, typography, spacing and components." actions={<Button variant="primary">Import</Button>} />',
    description: 'Page title, description and trailing actions.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'description', type: 'string', label: 'Description', group: 'content' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
      { name: 'spaceBelow', type: 'number', label: 'Space below', group: 'layout', options: SPACE },
    ],
  },
  {
    name: 'RunHeader', label: 'Run header', category: 'Layout',
    snippet: '<RunHeader title="Export to pull request" actions={<Button>Cancel</Button>}><strong>Repo</strong> statecraftapp/demo-bazaar · <strong>Branch</strong> main</RunHeader>',
    description: 'The ruled identity block at the top of a run page.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
      { name: 'breakAll', type: 'boolean', label: 'Break long URLs', group: 'typography' },
      children,
    ],
  },
  {
    name: 'SectionHeader', label: 'Section header', category: 'Layout',
    snippet: '<SectionHeader title="Components" meta="38" />',
    description: 'Title with mono meta and a rule under it, above a full-width section.',
    props: [{ name: 'title', type: 'string', label: 'Title', group: 'content' }, { name: 'meta', type: 'string', label: 'Meta', group: 'content' }],
  },
  {
    name: 'SettingsSection', label: 'Settings section', category: 'Layout',
    snippet: '<SettingsSection title="Workspace name" help="Shown to everyone in this workspace."><Input defaultValue="Northwind" /></SettingsSection>',
    description: 'Title and help on a left rail, controls on the right.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'help', type: 'string', label: 'Help', group: 'content' },
      { name: 'danger', type: 'boolean', label: 'Danger', group: 'appearance' },
      children,
    ],
  },
  {
    name: 'Divider', label: 'Divider', category: 'Layout',
    snippet: '<Divider />',
    description: 'A hairline rule, optionally with a centred label.',
    props: [{ name: 'orientation', type: 'string', label: 'Orientation', group: 'layout', options: opts('horizontal', 'vertical') }, { name: 'label', type: 'string', label: 'Label', group: 'content' }],
  },

  // Type
  {
    name: 'Text', label: 'Text', category: 'Type',
    snippet: '<Text>Text</Text>',
    description: 'Body copy. Every property is a step on the type scale.',
    usage: 'Use `tone="secondary"` for supporting copy. Use `as="p"` for paragraphs.',
    props: [
      { name: 'size', type: 'string', label: 'Size', group: 'typography', options: SIZES },
      { name: 'tone', type: 'string', label: 'Tone', group: 'typography', options: TONES },
      { name: 'weight', type: 'string', label: 'Weight', group: 'typography', options: WEIGHTS },
      { name: 'mono', type: 'boolean', label: 'Mono', group: 'typography' },
      { name: 'tight', type: 'boolean', label: 'Tight tracking', group: 'typography' },
      { name: 'truncate', type: 'boolean', label: 'Truncate', group: 'typography' },
      { name: 'breakAll', type: 'boolean', label: 'Break anywhere', group: 'typography' },
      children,
    ],
  },
  {
    name: 'Heading', label: 'Heading', category: 'Type',
    snippet: '<Heading level={2}>Text</Heading>',
    description: 'Headings 1 to 4. Level 1 is the page title.',
    props: [{ name: 'level', type: 'number', label: 'Level', group: 'typography', options: opts(1, 2, 3, 4) }, { name: 'weight', type: 'string', label: 'Weight', group: 'typography', options: WEIGHTS }, children],
  },
  {
    name: 'Eyebrow', label: 'Eyebrow', category: 'Type',
    snippet: '<Eyebrow>Text</Eyebrow>',
    description: 'Small uppercase mono label above a section.',
    props: [{ name: 'tone', type: 'string', label: 'Tone', group: 'typography', options: TONES }, children],
  },

  // Actions
  {
    name: 'Button', label: 'Button', category: 'Actions',
    snippet: '<Button variant="primary">Continue</Button>',
    description: 'Primary, secondary, ghost or danger action.',
    usage: 'One primary button per view. `danger` is for confirming a deletion. Use `asChild` to style a link.',
    props: [
      { name: 'variant', type: 'string', label: 'Variant', group: 'appearance', options: opts('primary', 'secondary', 'ghost', 'danger', 'link'), defaultValue: 'secondary' },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm') },
      { name: 'fullWidth', type: 'boolean', label: 'Full width', group: 'layout' },
      disabled, children,
    ],
  },
  {
    name: 'IconButton', label: 'Icon button', category: 'Actions',
    snippet: '<IconButton label="Close">×</IconButton>',
    description: 'Square borderless button holding one icon.',
    props: [
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm') },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'danger') },
      disabled, children,
    ],
  },

  // Forms
  {
    name: 'Field', label: 'Field', category: 'Forms',
    snippet: '<Field label="Email" hint="We send the invite here."><Input type="email" placeholder="name@example.com" /></Field>',
    description: 'Label, control, hint and error, wired for assistive tech.',
    props: [
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'labelStyle', type: 'string', label: 'Label style', group: 'typography', options: opts('caps', 'sentence') },
      { name: 'hint', type: 'string', label: 'Hint', group: 'content' },
      { name: 'error', type: 'string', label: 'Error', group: 'state' },
      children,
    ],
  },
  {
    name: 'Input', label: 'Input', category: 'Forms',
    snippet: '<Input placeholder="Northwind" />',
    description: 'Single-line text field.',
    props: [
      { name: 'placeholder', type: 'string', label: 'Placeholder', group: 'content' },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm', 'lg') },
      { name: 'mono', type: 'boolean', label: 'Mono', group: 'appearance' },
      { name: 'onPanel', type: 'boolean', label: 'On a panel', group: 'appearance' },
      { name: 'invalid', type: 'boolean', label: 'Invalid', group: 'state' },
      disabled,
    ],
  },
  {
    name: 'Textarea', label: 'Textarea', category: 'Forms',
    snippet: '<Textarea placeholder="Describe the change" rows={4} />',
    description: 'Multi-line text field.',
    props: [
      { name: 'placeholder', type: 'string', label: 'Placeholder', group: 'content' },
      { name: 'rows', type: 'number', label: 'Rows', group: 'layout' },
      { name: 'onPanel', type: 'boolean', label: 'On a panel', group: 'appearance' },
      disabled,
    ],
  },
  {
    name: 'Select', label: 'Select', category: 'Forms',
    snippet: '<Select defaultValue="editor"><option value="owner">Owner</option><option value="editor">Editor</option><option value="viewer">Viewer</option></Select>',
    description: 'Native select styled as a field. `face` replaces the closed text with a rich row; the native select stays on top for input and assistive tech.',
    props: [{ name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm', 'lg') }, disabled, children],
  },
  {
    name: 'Checkbox', label: 'Checkbox', category: 'Forms',
    snippet: '<Checkbox label="Email me when a run finishes" defaultChecked />',
    description: 'Checkbox with an optional label. `size="lg"` is the 20px box that leads a row you pick.',
    props: [{ name: 'label', type: 'string', label: 'Label', group: 'content' }, { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('md', 'lg') }, { name: 'defaultChecked', type: 'boolean', label: 'Checked', group: 'state' }, disabled],
  },
  {
    name: 'FieldLabel', label: 'Field label', category: 'Forms',
    snippet: '<FieldLabel>Text</FieldLabel>',
    description: 'A field label on its own, for a control that is not a single input.',
    props: [{ name: 'labelStyle', type: 'string', label: 'Label style', group: 'typography', options: opts('caps', 'sentence') }, children],
  },

  // Containers
  {
    name: 'Card', label: 'Card', category: 'Containers',
    snippet: '<Card><Text>Card content</Text></Card>',
    description: 'A bordered box: plain, recessed (quiet), outline, or raised with a header and footer.',
    usage: 'Use `tone="raised"` on run and import pages: a white card on the white page, with optional `title`, `meta` and a grey `footer` band. Raised has no padding by default, so rows and grids sit flush.',
    props: [
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('plain', 'quiet', 'outline', 'dashed', 'raised') },
      padding,
      { name: 'eyebrow', type: 'string', label: 'Eyebrow', group: 'content' },
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'meta', type: 'string', label: 'Meta', group: 'content' },
      { name: 'headerAction', type: 'expression', label: 'Header action', group: 'content' },
      { name: 'footer', type: 'expression', label: 'Footer', group: 'content' },
      children,
    ],
  },

  // Feedback
  {
    name: 'Badge', label: 'Badge', category: 'Feedback',
    snippet: '<Badge tone="success">Live</Badge>',
    description: 'Uppercase mono status label.',
    props: [{ name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'active', 'accent', 'success', 'warning', 'error') }, children],
  },
  {
    name: 'CountBadge', label: 'Count badge', category: 'Feedback',
    snippet: '<CountBadge count={3} />',
    description: 'A number chip.',
    props: [{ name: 'count', type: 'number', label: 'Count', group: 'content' }, { name: 'active', type: 'boolean', label: 'Active', group: 'state' }],
  },
  {
    name: 'Callout', label: 'Callout', category: 'Feedback',
    snippet: '<Callout tone="success" title="Pull request opened" meta="#412 · 6 files" actions={<Button variant="primary">Open on GitHub</Button>} />',
    description: 'Tinted card announcing an outcome.',
    props: [
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('success', 'accent', 'warning', 'error') },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm') },
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'meta', type: 'string', label: 'Meta', group: 'content' },
      { name: 'note', type: 'string', label: 'Note', group: 'content' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
    ],
  },
  {
    name: 'StatusStrip', label: 'Status strip', category: 'Feedback',
    snippet: '<StatusStrip title="1 folder was removed on disk and moved to Trash." actions={<Button size="sm" variant="ghost">Undo</Button>} />',
    description: 'Compact single-line inline status bar for background events.',
    props: [
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'accent', 'success', 'warning', 'error') },
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'note', type: 'string', label: 'Note', group: 'content' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
    ],
  },
  {
    name: 'ErrorBlock', label: 'Error block', category: 'Feedback',
    snippet: '<ErrorBlock message="The build failed." hint="Check install.packageManager in statecraft.yaml." />',
    description: 'Why something stopped, in a tinted panel.',
    props: [{ name: 'message', type: 'string', label: 'Message', group: 'content' }, { name: 'hint', type: 'string', label: 'Hint', group: 'content' }],
  },
  {
    name: 'Spinner', label: 'Spinner', category: 'Feedback',
    snippet: '<Spinner />',
    description: 'Indeterminate progress ring.',
    props: [{ name: 'size', type: 'number', label: 'Size', group: 'appearance' }],
  },
  {
    name: 'Spinning', label: 'Spinning', category: 'Feedback',
    snippet: '<Spinning>↻</Spinning>',
    description: 'Rotates its child.',
    props: [children],
  },
  {
    name: 'Pulse', label: 'Pulse', category: 'Feedback',
    snippet: '<Pulse />',
    description: 'Pulsing dot: an agent is working.',
    props: [{ name: 'size', type: 'number', label: 'Size', group: 'appearance' }],
  },

  // Overlays
  {
    name: 'Modal', label: 'Modal', category: 'Overlays',
    snippet: '<Modal title="New project" onClose={() => {}} footer={<Button variant="primary">Create</Button>}><Field label="Name"><Input /></Field></Modal>',
    description: 'Centred dialog with Escape and scrim to close.',
    usage: 'On the canvas a Modal covers the frame, so give its state its own frame.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'description', type: 'string', label: 'Description', group: 'content' },
      { name: 'variant', type: 'string', label: 'Variant', group: 'appearance', options: opts('panel', 'sheet') },
      { name: 'width', type: 'number', label: 'Width', group: 'layout' },
      { name: 'dismissable', type: 'boolean', label: 'Dismissable', group: 'state' },
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'danger') },
      { name: 'align', type: 'string', label: 'Align', group: 'layout', options: opts('center', 'top') },
      { name: 'footer', type: 'expression', label: 'Footer', group: 'content' },
      children,
    ],
  },
  {
    name: 'MenuPanel', label: 'Menu panel', category: 'Overlays',
    snippet: '<MenuPanel><MenuLabel>Import from</MenuLabel><MenuItem description="Public repos work without installing">GitHub</MenuItem><MenuItem>Local folder</MenuItem></MenuPanel>',
    description: 'Glass panel for a list of menu rows.',
    props: [children],
  },
  {
    name: 'MenuItem', label: 'Menu item', category: 'Overlays',
    snippet: '<MenuItem description="Open a pull request">GitHub</MenuItem>',
    description: 'One row in a popover menu.',
    props: [{ name: 'description', type: 'string', label: 'Description', group: 'content' }, { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'danger', 'muted') }, disabled, children],
  },
  {
    name: 'MenuLabel', label: 'Menu label', category: 'Overlays',
    snippet: '<MenuLabel>Text</MenuLabel>',
    description: 'Group label inside a menu.',
    props: [children],
  },
  {
    name: 'MenuSeparator', label: 'Menu separator', category: 'Overlays',
    snippet: '<MenuSeparator />',
    description: 'Rule between menu groups.',
  },

  // Navigation
  {
    name: 'Tabs', label: 'Tabs', category: 'Navigation',
    snippet: "<TabStrip><Tabs value=\"members\" onChange={() => {}} options={[{ value: 'members', label: 'Members', count: 4 }, { value: 'invites', label: 'Invites', count: 1 }]} /></TabStrip>",
    description: 'Underline tabs, page or panel size.',
    props: [
      { name: 'value', type: 'string', label: 'Selected', group: 'state' },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('page', 'panel') },
      { name: 'options', type: 'expression', label: 'Options', group: 'content' },
    ],
  },
  {
    name: 'TabStrip', label: 'Tab strip', category: 'Navigation',
    snippet: "<TabStrip><Tabs value=\"a\" onChange={() => {}} options={[{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }]} /></TabStrip>",
    description: 'The hairline that tab underlines sit on.',
    props: [children],
  },
  {
    name: 'Kbd', label: 'Key', category: 'Navigation',
    snippet: '<Kbd>⌘K</Kbd>',
    description: 'One key in a keyboard shortcut.',
    props: [children],
  },
  {
    name: 'Avatar', label: 'Avatar', category: 'Feedback',
    snippet: '<Avatar name="Priya Shah" email="priya@example.com" size={28} />',
    description: 'A round photo, or initials when there is none.',
    props: [
      { name: 'name', type: 'string', label: 'Name', group: 'content' },
      { name: 'email', type: 'string', label: 'Email', group: 'content' },
      { name: 'size', type: 'number', label: 'Size', group: 'appearance' },
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'accent', 'pending') },
    ],
  },
  {
    name: 'Tag', label: 'Tag', category: 'Feedback',
    snippet: '<Tag capitalize>editor</Tag>',
    description: 'Sentence-case chip: a role, a kind (outline), a status (tone).',
    props: [{ name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'success', 'warning', 'error', 'accent') }, { name: 'outline', type: 'boolean', label: 'Outline', group: 'appearance' }, { name: 'capitalize', type: 'boolean', label: 'Capitalise', group: 'typography' }, { name: 'mono', type: 'boolean', label: 'Mono (file path)', group: 'typography' }, { name: 'pill', type: 'boolean', label: 'Pill', group: 'appearance' }, children],
  },
  {
    name: 'StatusIcon', label: 'Status icon', category: 'Feedback',
    snippet: '<StatusIcon status="ok" label="Renders" />',
    description: 'A status as a coloured line icon: renders, warning, failed, not checked yet.',
    props: [
      { name: 'status', type: 'string', label: 'Status', group: 'state', options: opts('ok', 'warning', 'error', 'pending', 'off') },
      { name: 'size', type: 'number', label: 'Size', group: 'appearance' },
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
    ],
  },
  {
    name: 'StatusDot', label: 'Status dot', category: 'Feedback',
    snippet: '<StatusDot tone="success">Active</StatusDot>',
    description: 'A coloured dot and a label.',
    props: [{ name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'muted', 'success', 'warning', 'error', 'accent') }, { name: 'emphasis', type: 'boolean', label: 'Colour the label', group: 'appearance' }, { name: 'quiet', type: 'boolean', label: 'Grey label', group: 'appearance' }, children],
  },
  {
    name: 'Table', label: 'Table', category: 'Layout',
    snippet: '<Table columns="minmax(0, 2fr) 1fr 32px"><TableRow header><TableCell header>Member</TableCell><TableCell header>Role</TableCell><TableCell header /></TableRow><TableRow><TableCell><Text weight="medium">Priya Shah</Text></TableCell><TableCell><Tag capitalize>editor</Tag></TableCell><TableCell align="end"><ActionMenu actions={[]} /></TableCell></TableRow></Table>',
    description: 'A ruled list on a shared grid: members, tokens, invoices.',
    usage: '`columns` is a CSS grid-template-columns value. Every TableRow inherits it.',
    props: [{ name: 'columns', type: 'string', label: 'Columns', group: 'layout' }, { name: 'gap', type: 'number', label: 'Column gap', group: 'layout', options: SPACE }, children],
  },
  {
    name: 'TableRow', label: 'Table row', category: 'Layout',
    snippet: '<TableRow><TableCell>Text</TableCell></TableRow>',
    description: 'One row of a Table.',
    props: [{ name: 'header', type: 'boolean', label: 'Header row', group: 'appearance' }, { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'accent', 'muted') }, children],
  },
  {
    name: 'TableCell', label: 'Table cell', category: 'Layout',
    snippet: '<TableCell>Text</TableCell>',
    description: 'One cell of a TableRow.',
    props: [{ name: 'align', type: 'string', label: 'Align', group: 'layout', options: opts('start', 'end') }, children],
  },
  {
    name: 'ActionMenu', label: 'Action menu', category: 'Overlays',
    snippet: "<ActionMenu actions={[{ label: 'Copy invite link', onSelect: () => {} }, { label: 'Revoke invite', danger: true, onSelect: () => {} }]} />",
    description: 'A "More actions" kebab that opens a short list.',
    props: [{ name: 'actions', type: 'expression', label: 'Actions', group: 'content' }, { name: 'triggerLabel', type: 'string', label: 'Trigger label', group: 'content' }, disabled],
  },
  {
    name: 'CopyField', label: 'Copy field', category: 'Forms',
    snippet: '<CopyField label="Invite link" value="https://editor.statecraft.example.com/join/7f3a9c" />',
    description: 'A read-only value with a Copy button.',
    props: [
      { name: 'value', type: 'string', label: 'Value', group: 'content' },
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm') },
    ],
  },
  {
    name: 'IconTile', label: 'Icon tile', category: 'Feedback',
    snippet: '<IconTile>⌘</IconTile>',
    description: 'A square tile holding one icon or brand mark. `inverse` is the solid GitHub tile; `well` is a grey row lead; `tint` is a borderless accent tile (a journey run).',
    props: [{ name: 'size', type: 'number', label: 'Size', group: 'appearance' }, { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('neutral', 'accent', 'muted', 'inverse', 'well', 'tint') }, children],
  },
  {
    name: 'Icon', label: 'Icon', category: 'Feedback',
    snippet: '<Icon name="gitBranch" size={16} />',
    description: 'One line icon from a closed set, in the current text colour.',
    usage: 'Decorative unless `label` is set. Names: check, x, circleCheck, circleX, triangleAlert, clock, play, fileCode, folder, package, gitBranch, chevronRight, chevronDown, arrowUp, globe, laptop, route, layers, download, terminal.',
    props: [
      { name: 'name', type: 'string', label: 'Icon', group: 'content', options: opts('check', 'x', 'circleCheck', 'circleX', 'triangleAlert', 'clock', 'play', 'fileCode', 'folder', 'package', 'gitBranch', 'chevronRight', 'chevronDown', 'arrowUp', 'globe', 'laptop', 'route', 'layers', 'download', 'terminal') },
      { name: 'size', type: 'number', label: 'Size', group: 'appearance' },
      { name: 'strokeWidth', type: 'number', label: 'Stroke width', group: 'appearance' },
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: TONES },
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
    ],
  },
  {
    name: 'KeyValueGrid', label: 'Key-value grid', category: 'Containers',
    snippet: "<Card tone=\"raised\" title=\"Overview\"><KeyValueGrid items={[{ label: 'Name', value: 'Northwind Pay' }, { label: 'Slug', value: 'northwind-pay', mono: true }, { label: 'Framework', value: 'React' }, { label: 'Entry', value: 'src/index.ts', mono: true }]} /></Card>",
    description: 'Label and value pairs in ruled cells, one or two columns.',
    usage: 'Put it flush inside `Card tone="raised"`. Set `mono` on values that are paths or identifiers.',
    props: [
      { name: 'items', type: 'expression', label: 'Items', group: 'content' },
      { name: 'columns', type: 'number', label: 'Columns', group: 'layout', options: opts(1, 2) },
    ],
  },
  {
    name: 'StatusGrid', label: 'Status grid', category: 'Containers',
    snippet: '<Card tone="raised" title="Components" meta="4 included · 3 render"><StatusGrid><StatusCell name="Button" detail="Actions" status="ok" /><StatusCell name="TextField" detail="Forms" status="ok" /><StatusCell name="RecipientPicker" detail="Money" status="warning" /><StatusCell name="Badge" detail="Feedback" status="ok" /></StatusGrid></Card>',
    description: 'A ruled grid of named items, each with a status icon.',
    props: [{ name: 'columns', type: 'number', label: 'Columns', group: 'layout', options: opts(2, 3, 4) }, children],
  },
  {
    name: 'StatusCell', label: 'Status cell', category: 'Containers',
    snippet: '<StatusCell name="AmountEntry" detail="Money" status="pending" />',
    description: 'One item in a StatusGrid. A warning colours the name; off fades it.',
    props: [
      { name: 'name', type: 'string', label: 'Name', group: 'content' },
      { name: 'detail', type: 'string', label: 'Detail', group: 'content' },
      { name: 'status', type: 'string', label: 'Status', group: 'state', options: opts('ok', 'warning', 'error', 'pending', 'off') },
      { name: 'statusLabel', type: 'string', label: 'Status label', group: 'content' },
      { name: 'trailing', type: 'expression', label: 'Trailing', group: 'content' },
    ],
  },
  {
    name: 'GroupedList', label: 'Grouped list', category: 'Containers',
    snippet: '<GroupedList><GroupedRow lead={<IconTile size={36} tone="inverse"><Icon name="gitBranch" size={18} /></IconTile>} title="GitHub" status="northwind-labs" trailing={<Tag tone="success">Connected</Tag>} onClick={() => {}} /><GroupedRow lead={<IconTile size={36} tone="well"><Icon name="laptop" size={17} /></IconTile>} title="Local folder" status="Read from this Mac" onClick={() => {}} /></GroupedList>',
    description: 'Rows in one raised card, divided by inset hairlines.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'meta', type: 'string', label: 'Meta', group: 'content' },
      { name: 'footer', type: 'expression', label: 'Footer', group: 'content' },
      { name: 'maxHeight', type: 'number', label: 'Max height', group: 'layout' },
      children,
    ],
  },
  {
    name: 'GroupedRow', label: 'Grouped row', category: 'Containers',
    snippet: '<GroupedRow lead={<IconTile size={36} tone="well"><Icon name="globe" size={17} /></IconTile>} title="Other git host" status="Gitea, Bitbucket, self-hosted" trailing="Not connected" onClick={() => {}} />',
    description: 'One row of a GroupedList: a lead, a title and status line, and something at the end.',
    usage: 'Give it `onClick` or `asChild` (with a link as the only child) to make it a button or link; it then gets a chevron and a hover fill. Use `alignTop` with `details` for a taller row.',
    props: [
      { name: 'lead', type: 'expression', label: 'Lead', group: 'content' },
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'status', type: 'string', label: 'Status', group: 'content' },
      { name: 'meta', type: 'string', label: 'Meta', group: 'content' },
      { name: 'details', type: 'expression', label: 'Details', group: 'content' },
      { name: 'trailing', type: 'expression', label: 'Trailing', group: 'content' },
      { name: 'chevron', type: 'boolean', label: 'Chevron', group: 'appearance' },
      { name: 'inset', type: 'number', label: 'Hairline inset', group: 'layout' },
      { name: 'alignTop', type: 'boolean', label: 'Align to top', group: 'layout' },
      { name: 'as', type: 'string', label: 'Element', group: 'appearance', options: opts('div', 'label') },
      disabled,
    ],
  },
  {
    name: 'CodeBlock', label: 'Code block', category: 'Type',
    snippet: '<CodeBlock>{`statecraft design-system publish --manifest ./statecraft.yaml`}</CodeBlock>',
    description: 'Preformatted code or config.',
    props: [{ name: 'size', type: 'string', label: 'Size', group: 'typography', options: opts('regular', 'sm') }, { name: 'wrap', type: 'boolean', label: 'Wrap lines', group: 'typography' }, { name: 'maxHeight', type: 'number', label: 'Max height', group: 'layout' }, children],
  },
  {
    name: 'Disclosure', label: 'Disclosure', category: 'Containers',
    snippet: '<Disclosure summary="Revoked tokens (2)"><Text size="sm" tone="secondary">ci-deploy · revoked 3 Sept</Text></Disclosure>',
    description: 'A summary line that reveals more.',
    props: [{ name: 'summary', type: 'string', label: 'Summary', group: 'content' }, { name: 'meta', type: 'string', label: 'Meta', group: 'content' }, { name: 'defaultOpen', type: 'boolean', label: 'Open', group: 'state' }, { name: 'marker', type: 'boolean', label: 'Marker', group: 'appearance', defaultValue: true }, children],
  },
  {
    name: 'List', label: 'List', category: 'Type',
    snippet: '<List><ListItem>Unlimited projects</ListItem><ListItem>Shared design systems</ListItem></List>',
    description: 'A bulleted, numbered or unmarked list.',
    props: [{ name: 'marker', type: 'string', label: 'Marker', group: 'appearance', options: opts('bullet', 'number', 'none') }, { name: 'loose', type: 'boolean', label: 'Loose', group: 'typography' }, gap, { name: 'size', type: 'string', label: 'Size', group: 'typography', options: SIZES }, children],
  },
  {
    name: 'ListItem', label: 'List item', category: 'Type',
    snippet: '<ListItem>Text</ListItem>',
    description: 'One item in a List.',
    props: [children],
  },
  {
    name: 'SegmentedControl', label: 'Segmented control', category: 'Navigation',
    snippet: "<SegmentedControl label=\"Show\" value=\"all\" onChange={() => {}} options={[{ value: 'all', label: 'All' }, { value: 'in', label: 'Imports' }, { value: 'out', label: 'Exports' }]} />",
    description: 'Mutually exclusive pill options: a filter, a view mode.',
    props: [{ name: 'value', type: 'string', label: 'Selected', group: 'state' }, { name: 'options', type: 'expression', label: 'Options', group: 'content' }, { name: 'label', type: 'string', label: 'Accessible label', group: 'content' }],
  },
  {
    name: 'Band', label: 'Band', category: 'Layout',
    snippet: '<Band><Text size="sm">You have 1 invite waiting.</Text></Band>',
    description: 'A full-width strip across the top of a page.',
    props: [children],
  },
  {
    name: 'TabLinks', label: 'Tab links', category: 'Navigation',
    snippet: '<TabStrip><TabLinks label="Account"><TabLink active><a href="#">Profile</a></TabLink><TabLink active={false}><a href="#">Billing</a></TabLink></TabLinks></TabStrip>',
    description: 'Navigation tabs where each tab is a link.',
    props: [{ name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('page', 'panel') }, children],
  },
  {
    name: 'TabLink', label: 'Tab link', category: 'Navigation',
    snippet: '<TabLink active><a href="#">Profile</a></TabLink>',
    description: 'One link tab. Wrap a router link.',
    props: [{ name: 'active', type: 'boolean', label: 'Active', group: 'state' }, children],
  },
  // Shell
  {
    name: 'TopBar', label: 'Top bar', category: 'Shell',
    snippet: '<TopBar end={<Avatar name="Priya Shah" size={32} />}><ShellLogo /><Text size="base" weight="medium">Northwind</Text></TopBar>',
    description: 'The sticky 52px bar across the top of every admin page.',
    usage: 'Put the logo and workspace switcher in `children`; `end` holds the right-hand controls. `narrow` tightens the side padding below 768px.',
    props: [
      { name: 'narrow', type: 'boolean', label: 'Narrow', group: 'layout' },
      { name: 'end', type: 'expression', label: 'End', group: 'content' },
      children,
    ],
  },
  {
    name: 'ShellLogo', label: 'Statecraft logo', category: 'Shell',
    snippet: '<ShellLogo />',
    description: 'The Statecraft mark at the far left of the top bar.',
  },
  {
    name: 'ShellNavBar', label: 'Shell nav bar', category: 'Shell',
    snippet: '<ShellNavBar><TabStrip><TabLinks size="nav"><TabLink active><a href="#">Projects</a></TabLink><TabLink active={false}><a href="#">Members</a></TabLink></TabLinks></TabStrip></ShellNavBar>',
    description: 'The sticky row under the top bar that holds the section tabs.',
    props: [children],
  },
  {
    name: 'AccountAvatar', label: 'Account avatar', category: 'Shell',
    snippet: '<AccountAvatar initial="P" />',
    description: 'The account menu avatar: a photo, or an initial on the brand gradient.',
    props: [
      { name: 'imageUrl', type: 'string', label: 'Image URL', group: 'content' },
      { name: 'initial', type: 'string', label: 'Initial', group: 'content' },
    ],
  },
  {
    name: 'WorkspaceChip', label: 'Workspace chip', category: 'Shell',
    snippet: '<WorkspaceChip current>N</WorkspaceChip>',
    description: "A workspace's initial in a square chip.",
    props: [
      { name: 'size', type: 'string', label: 'Size', group: 'appearance', options: opts('regular', 'sm') },
      { name: 'current', type: 'boolean', label: 'Current', group: 'state' },
      children,
    ],
  },
  {
    name: 'Popover', label: 'Popover', category: 'Overlays',
    snippet: '<Popover trigger={<Button size="sm">Open</Button>}><Text size="sm">Popover content</Text></Popover>',
    description: 'A trigger and a floating panel on the popover surface.',
    usage: 'Use `material="glass"` only for chrome floating over the canvas.',
    props: [{ name: 'trigger', type: 'expression', label: 'Trigger', group: 'content' }, { name: 'align', type: 'string', label: 'Align', group: 'layout', options: opts('start', 'center', 'end') }, { name: 'material', type: 'string', label: 'Material', group: 'appearance', options: opts('solid', 'glass') }, children],
  },
  {
    name: 'PopoverSurface', label: 'Popover surface', category: 'Overlays',
    snippet: '<PopoverSurface><MenuItem>Rename</MenuItem><MenuItem tone="danger">Delete</MenuItem></PopoverSurface>',
    description: 'The popover panel on its own, rendered in place.',
    props: [{ name: 'material', type: 'string', label: 'Material', group: 'appearance', options: opts('solid', 'glass') }, { name: 'flush', type: 'boolean', label: 'No padding', group: 'layout' }, children],
  },
  {
    name: 'PopoverClose', label: 'Popover close', category: 'Overlays',
    snippet: '<PopoverClose asChild><Button size="sm">Done</Button></PopoverClose>',
    description: 'Wraps a control inside a Popover so it closes the panel.',
    props: [children],
  },
  {
    name: 'TextLink', label: 'Text link', category: 'Actions',
    snippet: '<TextLink href="#">Open project →</TextLink>',
    description: 'A link inside running text.',
    props: [{ name: 'href', type: 'string', label: 'Href', group: 'content' }, { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('accent', 'quiet') }, children],
  },
  {
    name: 'ListRow', label: 'List row', category: 'Layout',
    snippet: '<ListRow><Text weight="medium" tight>Northwind Pay</Text></ListRow>',
    description: 'One ruled row in a plain list, optionally clickable or selected.',
    props: [
      { name: 'selected', type: 'boolean', label: 'Selected', group: 'state' },
      { name: 'paddingX', type: 'number', label: 'Padding X', group: 'layout' },
      children,
    ],
  },
  // Editor
  {
    name: 'FloatingWindowFrame', label: 'Floating window', category: 'Editor',
    snippet: '<FloatingWindowFrame title="States" closeLabel="Close States" onClose={() => {}} x={24} y={24} width={280} height={320} zIndex={1}><PanelArea><Stack gap={1} padding={2}><StateChip name="Empty basket" active /><StateChip name="Checkout" /></Stack></PanelArea></FloatingWindowFrame>',
    description: 'A draggable, resizable glass window over the canvas with a title and close button.',
    usage: 'Position comes from `x`, `y`, `width` and `height` in pixels.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'closeLabel', type: 'string', label: 'Close label', group: 'content' },
      { name: 'x', type: 'number', label: 'X', group: 'layout' },
      { name: 'y', type: 'number', label: 'Y', group: 'layout' },
      { name: 'width', type: 'number', label: 'Width', group: 'layout' },
      { name: 'height', type: 'number', label: 'Height', group: 'layout' },
      { name: 'zIndex', type: 'number', label: 'Stack order', group: 'layout' },
      { name: 'animating', type: 'boolean', label: 'Animate position', group: 'state' },
      children,
    ],
  },
  {
    name: 'DockBar', label: 'Dock', category: 'Editor',
    snippet: '<DockBar label="Panels"><DockButton icon="◇" label="States" active /><DockButton icon="≡" label="Layers" /><DockDivider /><DockButton icon="T" aria-label="Text tool" /></DockBar>',
    description: 'The bottom-centre glass bar that holds panel toggles and canvas tools.',
    props: [{ name: 'label', type: 'string', label: 'Accessible label', group: 'content' }, children],
  },
  {
    name: 'DockButton', label: 'Dock button', category: 'Editor',
    snippet: '<DockBar label="Panels"><DockButton icon="◎" label="Comments" badge={3} /></DockBar>',
    description: 'One dock chip: a panel toggle, a labelled action or an icon tool.',
    props: [
      { name: 'icon', type: 'string', label: 'Icon', group: 'content' },
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'badge', type: 'number', label: 'Badge count', group: 'content' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
      { name: 'slim', type: 'boolean', label: 'Slim', group: 'layout' },
      disabled,
    ],
  },
  {
    name: 'DockItem', label: 'Dock item', category: 'Editor',
    snippet: '<DockBar label="Panels"><DockItem><DockButton icon="◇" label="States" /><DockAddButton aria-label="Add state" /></DockItem></DockBar>',
    description: 'Groups a dock chip with its attached add button.',
    props: [children],
  },
  {
    name: 'DockAddButton', label: 'Dock add button', category: 'Editor',
    snippet: '<DockBar label="Panels"><DockItem><DockButton icon="◎" label="Comments" /><DockAddButton aria-label="Add comment" /></DockItem></DockBar>',
    description: 'The plus action attached to a dock chip, such as Add state.',
    props: [{ name: 'active', type: 'boolean', label: 'Active', group: 'state' }, disabled],
  },
  {
    name: 'DockDivider', label: 'Dock divider', category: 'Editor',
    snippet: '<DockBar label="Panels"><DockButton icon="◇" label="States" /><DockDivider /><DockButton icon="T" aria-label="Text tool" /></DockBar>',
    description: 'A short vertical rule between groups in the dock.',
  },
  {
    name: 'StatusToolbarFrame', label: 'Status toolbar', category: 'Editor',
    snippet: '<StatusToolbarFrame><Text size="xs" tone="secondary">Saved</Text><ZoomControl percent={100} onZoomIn={() => {}} onZoomOut={() => {}} onReset={() => {}} /><ToolbarButton icon="▶" label="Play" /></StatusToolbarFrame>',
    description: 'The top-right glass bar for sync status, presence and view controls.',
    props: [children],
  },
  {
    name: 'ToolbarButton', label: 'Toolbar button', category: 'Editor',
    snippet: '<StatusToolbarFrame><ToolbarButton icon="▶" label="Play" /><ToolbarButton icon="?" square aria-label="Keyboard shortcuts" /></StatusToolbarFrame>',
    description: 'A bordered button in the status toolbar.',
    props: [
      { name: 'icon', type: 'string', label: 'Icon', group: 'content' },
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
      { name: 'square', type: 'boolean', label: 'Square', group: 'layout' },
      { name: 'dot', type: 'string', label: 'Dot tooltip', group: 'content' },
      disabled,
    ],
  },
  {
    name: 'ZoomControl', label: 'Zoom control', category: 'Editor',
    snippet: '<ZoomControl percent={75} onZoomIn={() => {}} onZoomOut={() => {}} onReset={() => {}} />',
    description: 'Zoom out, the zoom level and zoom in.',
    props: [{ name: 'percent', type: 'number', label: 'Zoom percent', group: 'content' }],
  },
  {
    name: 'DetailsCardFrame', label: 'Details card', category: 'Editor',
    snippet: '<DetailsCardFrame title="Checkout journey" zIndex={1} collapsed={false} onHome={() => {}} onExpand={() => {}} onMinimise={() => {}} onRename={() => {}}><DetailsSection label="Design system"><Text size="sm">Bazaar</Text></DetailsSection></DetailsCardFrame>',
    description: 'The top-left project card: home, project name, rename and minimise.',
    props: [
      { name: 'title', type: 'string', label: 'Project name', group: 'content' },
      { name: 'zIndex', type: 'number', label: 'Stack order', group: 'layout' },
      { name: 'collapsed', type: 'boolean', label: 'Minimised', group: 'state' },
      children,
    ],
  },

  // Editor / Panels
  {
    name: 'PanelHeader', label: 'Panel header', category: 'Editor / Panels',
    snippet: '<PanelHeader><Input placeholder="Filter states" /></PanelHeader>',
    description: 'The ruled strip at the top of a dock window.',
    props: [children],
  },
  {
    name: 'PanelArea', label: 'Panel area', category: 'Editor / Panels',
    snippet: '<PanelArea><Stack gap={1} padding={2}><StateChip name="Empty basket" /><StateChip name="Checkout" /></Stack></PanelArea>',
    description: 'A dock window region that fills the remaining height and scrolls.',
    props: [
      { name: 'recessed', type: 'boolean', label: 'Recessed', group: 'appearance' },
      { name: 'dimmed', type: 'boolean', label: 'Dimmed', group: 'state' },
      { name: 'scroll', type: 'boolean', label: 'Scroll', group: 'layout', defaultValue: true },
      children,
    ],
  },
  {
    name: 'DetailsSection', label: 'Details section', category: 'Editor / Panels',
    snippet: '<DetailsSection label="States" action={<Text size="xs" tone="secondary">4</Text>}><Text size="sm">Empty basket, Basket, Checkout, Order confirmed</Text></DetailsSection>',
    description: 'One section of the details card: a label over its content.',
    props: [
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'heading', type: 'boolean', label: 'Heading', group: 'typography' },
      { name: 'action', type: 'expression', label: 'Action', group: 'content' },
      { name: 'end', type: 'boolean', label: 'Push to bottom', group: 'layout' },
      children,
    ],
  },
  {
    name: 'StateChip', label: 'State chip', category: 'Editor / Panels',
    snippet: '<StateChip name="Checkout" active status={{ tone: "error", label: "This state does not render" }} />',
    description: 'A sortable state in the States panel: grip, status dot, name and actions.',
    props: [
      { name: 'name', type: 'string', label: 'Name', group: 'content' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
      { name: 'editing', type: 'boolean', label: 'Editing', group: 'state' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
    ],
  },
  {
    name: 'TreeRow', label: 'Tree row', category: 'Editor / Panels',
    snippet: '<Stack gap={0}><TreeRow depth={0} icon="▢">Stack</TreeRow><TreeRow depth={1} icon="T" active>Heading</TreeRow><TreeRow depth={1} icon="▭">Button</TreeRow></Stack>',
    description: 'One element in the Layers tree, indented by depth.',
    props: [
      { name: 'depth', type: 'number', label: 'Depth', group: 'layout' },
      { name: 'icon', type: 'string', label: 'Icon', group: 'content' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
      children,
    ],
  },
  {
    name: 'PaletteTile', label: 'Palette tile', category: 'Editor / Panels',
    snippet: '<PaletteTile label="Button" title="Drag to place"><Button size="sm">Continue</Button></PaletteTile>',
    description: 'A component in the Components palette: its preview and name.',
    props: [
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'title', type: 'string', label: 'Tooltip', group: 'content' },
      children,
    ],
  },
  {
    name: 'ShortcutSheet', label: 'Shortcut sheet', category: 'Editor / Panels',
    snippet: '<ShortcutSheet footnote="On Windows, use Ctrl instead of ⌘."><ShortcutGroup title="Canvas"><ShortcutRow keys={<Kbd>T</Kbd>} action="Text tool" /><ShortcutRow keys={<Kbd>⌘Z</Kbd>} action="Undo" /></ShortcutGroup><ShortcutGroup title="Selection"><ShortcutRow keys={<Kbd>Esc</Kbd>} action="Clear selection" /></ShortcutGroup></ShortcutSheet>',
    description: 'The keyboard shortcut sheet: groups in a grid and a footnote.',
    props: [{ name: 'footnote', type: 'string', label: 'Footnote', group: 'content' }, children],
  },
  {
    name: 'ShortcutGroup', label: 'Shortcut group', category: 'Editor / Panels',
    snippet: '<ShortcutSheet><ShortcutGroup title="Canvas"><ShortcutRow keys={<Kbd>T</Kbd>} action="Text tool" /><ShortcutRow keys={<Kbd>C</Kbd>} action="Add comment" /></ShortcutGroup></ShortcutSheet>',
    description: 'A titled list of shortcuts inside the shortcut sheet.',
    props: [{ name: 'title', type: 'string', label: 'Title', group: 'content' }, children],
  },
  {
    name: 'ShortcutRow', label: 'Shortcut row', category: 'Editor / Panels',
    snippet: '<ShortcutSheet><ShortcutGroup title="Canvas"><ShortcutRow keys={<Kbd>⌘D</Kbd>} action="Duplicate" /></ShortcutGroup></ShortcutSheet>',
    description: 'One shortcut: the keys on the left, what they do on the right.',
    props: [{ name: 'keys', type: 'expression', label: 'Keys', group: 'content' }, { name: 'action', type: 'string', label: 'Action', group: 'content' }],
  },

  // Inspector
  {
    name: 'InspectorWindow', label: 'Inspector window', category: 'Inspector',
    snippet: '<InspectorWindow label="Properties" zIndex={1}><InspectorPanel><InspectorHeader title={<Text weight="medium">Button</Text>} onClose={() => {}} /><InspectorSectionHeader title="Props" description="From the design system" first /></InspectorPanel></InspectorWindow>',
    description: 'The floating glass frame the inspector sits in, top right over the canvas.',
    props: [
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
      { name: 'zIndex', type: 'number', label: 'Stack order', group: 'layout' },
      children,
    ],
  },
  {
    name: 'InspectorPanel', label: 'Inspector panel', category: 'Inspector',
    snippet: '<InspectorPanel inline><InspectorHeader title={<Text weight="medium">Heading</Text>} /><PropertyRow label="Text"><InspectorInput defaultValue="Your basket is empty" /></PropertyRow></InspectorPanel>',
    description: 'The inspector column that fills and scrolls.',
    props: [
      { name: 'disabled', type: 'boolean', label: 'Disabled', group: 'state' },
      { name: 'inline', type: 'boolean', label: 'Inline', group: 'layout' },
      children,
    ],
  },
  {
    name: 'InspectorHeader', label: 'Inspector header', category: 'Inspector',
    snippet: '<InspectorHeader eyebrow="Transition" title={<Text weight="medium">Basket to Checkout</Text>} onClose={() => {}} />',
    description: 'The ruled block at the top of the inspector: what is selected and a close button.',
    props: [
      { name: 'title', type: 'expression', label: 'Title', group: 'content' },
      { name: 'eyebrow', type: 'string', label: 'Eyebrow', group: 'content' },
      { name: 'closeLabel', type: 'string', label: 'Close label', group: 'content' },
      children,
    ],
  },
  {
    name: 'InspectorSectionHeader', label: 'Inspector section header', category: 'Inspector',
    snippet: '<InspectorSectionHeader title="Styles" description="Inline styles on this element" />',
    description: 'A titled divider between inspector sections.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'description', type: 'string', label: 'Description', group: 'content' },
      { name: 'first', type: 'boolean', label: 'First section', group: 'layout' },
    ],
  },
  {
    name: 'PropertyRow', label: 'Property row', category: 'Inspector',
    snippet: '<PropertyRow label="Label"><InspectorInput defaultValue="Continue to payment" /></PropertyRow>',
    description: 'A property label over its control.',
    props: [
      { name: 'label', type: 'string', label: 'Label', group: 'content' },
      { name: 'caps', type: 'boolean', label: 'Uppercase label', group: 'typography' },
      { name: 'gap', type: 'number', label: 'Gap', group: 'layout', options: opts(1, 1.5, 2) },
      { name: 'action', type: 'expression', label: 'Action', group: 'content' },
      children,
    ],
  },
  {
    name: 'PropertyGroup', label: 'Property group', category: 'Inspector',
    snippet: '<PropertyGroup label="Layout"><PropertyRow label="Gap"><InspectorInput defaultValue="12px" /></PropertyRow></PropertyGroup>',
    description: 'A collapsible group of property rows, open by default.',
    props: [{ name: 'label', type: 'string', label: 'Label', group: 'content' }, children],
  },
  {
    name: 'InspectorInput', label: 'Inspector input', category: 'Inspector',
    snippet: '<InspectorInput icon="W" defaultValue="320" />',
    description: 'The inspector text field, with an optional leading icon.',
    props: [
      { name: 'icon', type: 'string', label: 'Icon', group: 'content' },
      { name: 'placeholder', type: 'string', label: 'Placeholder', group: 'content' },
      { name: 'compact', type: 'boolean', label: 'Compact', group: 'layout' },
      { name: 'muted', type: 'boolean', label: 'Computed value', group: 'appearance' },
      { name: 'grow', type: 'boolean', label: 'Grow', group: 'layout' },
      disabled,
    ],
  },
  {
    name: 'ColorSwatch', label: 'Colour swatch', category: 'Inspector',
    snippet: '<ColorSwatch color="#1f6feb" size="md" aria-label="Accent" />',
    description: 'A colour chip. An empty colour draws a checkerboard.',
    props: [
      { name: 'color', type: 'string', label: 'Colour', group: 'appearance' },
      { name: 'size', type: 'string', label: 'Size', group: 'layout', options: opts('sm', 'md') },
      { name: 'round', type: 'boolean', label: 'Round', group: 'appearance' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
    ],
  },
  {
    name: 'TokenChip', label: 'Token chip', category: 'Inspector',
    snippet: '<Row gap={1}><TokenChip active>space-3</TokenChip><TokenChip>space-4</TokenChip></Row>',
    description: 'A design token chip. Click to apply.',
    props: [{ name: 'active', type: 'boolean', label: 'Active', group: 'state' }, children],
  },
  {
    name: 'OptionChips', label: 'Option chips', category: 'Inspector',
    snippet: '<OptionChips value="primary" options={[{ value: "primary", label: "Primary" }, { value: "secondary", label: "Secondary" }, { value: "ghost", label: "Ghost" }]} onChange={() => {}} />',
    description: 'Mutually exclusive values as bordered chips. The chosen one is filled.',
    props: [
      { name: 'value', type: 'string', label: 'Value', group: 'state' },
      { name: 'options', type: 'expression', label: 'Options', group: 'content' },
    ],
  },
  {
    name: 'IconToggleGroup', label: 'Icon toggle group', category: 'Inspector',
    snippet: '<IconToggleGroup value="left" options={[{ value: "left", icon: "⇤", title: "Align left" }, { value: "center", icon: "↔", title: "Align centre" }, { value: "right", icon: "⇥", title: "Align right" }]} onChange={() => {}} />',
    description: 'Icon options in an inset track, such as text alignment.',
    props: [
      { name: 'value', type: 'string', label: 'Value', group: 'state' },
      { name: 'options', type: 'expression', label: 'Options', group: 'content' },
    ],
  },
  {
    name: 'BreakpointTabs', label: 'Breakpoint tabs', category: 'Inspector',
    snippet: '<BreakpointTabs value="base" breakpoints={[{ name: "base", title: "All sizes" }, { name: "md", title: "768px and wider", marked: true }, { name: "lg", title: "1024px and wider" }]} onChange={() => {}} />',
    description: 'Breakpoint tabs in an inset track. A dot marks a tab that holds a value.',
    props: [
      { name: 'value', type: 'string', label: 'Value', group: 'state' },
      { name: 'breakpoints', type: 'expression', label: 'Breakpoints', group: 'content' },
    ],
  },

  // Chat
  {
    name: 'ChatMessage', label: 'Chat message', category: 'Chat',
    snippet: '<Stack gap={2}><ChatMessage from="user">Add an empty basket state.</ChatMessage><ChatMessage from="assistant" status={<ChatStatus state="working">Working</ChatStatus>}>I will add a state called Empty basket.</ChatMessage></Stack>',
    description: 'One turn in a chat transcript.',
    props: [
      { name: 'from', type: 'string', label: 'From', group: 'appearance', options: opts('user', 'assistant') },
      { name: 'status', type: 'expression', label: 'Status', group: 'content' },
      { name: 'footer', type: 'expression', label: 'Footer', group: 'content' },
      children,
    ],
  },
  {
    name: 'ChatStatus', label: 'Chat status', category: 'Chat',
    snippet: '<ChatStatus state="interrupted">Reply stopped</ChatStatus>',
    description: 'A dot and a muted label: the agent is working, or its reply was cut off.',
    props: [
      { name: 'state', type: 'string', label: 'State', group: 'state', options: opts('working', 'interrupted') },
      { name: 'title', type: 'string', label: 'Tooltip', group: 'content' },
      children,
    ],
  },
  {
    name: 'ChatThought', label: 'Chat thought', category: 'Chat',
    snippet: '<ChatMessage from="assistant"><ChatThought>The basket state needs a Continue shopping button.</ChatThought>Added Empty basket.</ChatMessage>',
    description: 'The model reasoning shown inside a reply.',
    props: [children],
  },
  {
    name: 'ChatToolCall', label: 'Chat tool call', category: 'Chat',
    snippet: '<ChatMessage from="assistant"><ChatToolCall name="create_state" status="ok" summary="Empty basket" /></ChatMessage>',
    description: 'One tool call inside a reply: name, status and a one-line summary.',
    props: [
      { name: 'name', type: 'string', label: 'Tool name', group: 'content' },
      { name: 'status', type: 'string', label: 'Status', group: 'state', options: opts('running', 'ok', 'error') },
      { name: 'summary', type: 'string', label: 'Summary', group: 'content' },
    ],
  },
  {
    name: 'ChatBar', label: 'Chat bar', category: 'Chat',
    snippet: '<ChatBar edge="bottom" density="compact" highlight>To use chat, add your Anthropic API key.</ChatBar>',
    description: 'A ruled strip in a chat window: the header, a notice or the composer.',
    props: [
      { name: 'edge', type: 'string', label: 'Rule edge', group: 'appearance', options: opts('top', 'bottom') },
      { name: 'density', type: 'string', label: 'Density', group: 'layout', options: opts('regular', 'compact') },
      { name: 'highlight', type: 'boolean', label: 'Highlight', group: 'appearance' },
      { name: 'title', type: 'string', label: 'Tooltip', group: 'content' },
      children,
    ],
  },
  {
    name: 'CommentCard', label: 'Comment card', category: 'Chat',
    snippet: '<CommentCard onClick={() => {}}><CommentEntry author="Priya Shah" time="5m ago">Can the total sit above the button?</CommentEntry></CommentCard>',
    description: 'A comment in a list. Warning tone marks one whose element is gone.',
    props: [{ name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('accent', 'warning') }, children],
  },
  {
    name: 'CommentEntry', label: 'Comment entry', category: 'Chat',
    snippet: '<Stack gap={0}><CommentEntry author="Priya Shah" time="5m ago">Can the total sit above the button?</CommentEntry><CommentEntry author="Sam Okafor" time="2m ago" variant="reply">Moved it.</CommentEntry></Stack>',
    description: 'One comment in a thread: author, age, text and actions.',
    props: [
      { name: 'author', type: 'string', label: 'Author', group: 'content' },
      { name: 'time', type: 'string', label: 'Time', group: 'content' },
      { name: 'variant', type: 'string', label: 'Variant', group: 'appearance', options: opts('root', 'reply') },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
      children,
    ],
  },
  {
    name: 'CommentMarker', label: 'Comment marker', category: 'Chat',
    snippet: '<div style={{ position: "relative", width: 120, height: 80 }}><CommentMarker number={1} x={40} y={24} active /></div>',
    description: 'The numbered pin on a commented element, positioned in frame coordinates.',
    props: [
      { name: 'number', type: 'number', label: 'Number', group: 'content' },
      { name: 'x', type: 'number', label: 'X', group: 'layout' },
      { name: 'y', type: 'number', label: 'Y', group: 'layout' },
      { name: 'active', type: 'boolean', label: 'Active', group: 'state' },
    ],
  },
  {
    name: 'PresenceStack', label: 'Presence stack', category: 'Chat',
    snippet: '<PresenceStack><PresenceAvatar label="PS" color="#1f6feb" title="Priya Shah" self /><PresenceAvatar label="SO" color="#d4572a" title="Sam Okafor" index={1} /></PresenceStack>',
    description: 'A row of overlapping collaborator avatars.',
    props: [children],
  },
  {
    name: 'PresenceAvatar', label: 'Presence avatar', category: 'Chat',
    snippet: '<PresenceStack><PresenceAvatar label="PS" color="#1f6feb" title="Priya Shah" /></PresenceStack>',
    description: 'A collaborator in their presence colour: initials or a photo.',
    props: [
      { name: 'label', type: 'string', label: 'Initials', group: 'content' },
      { name: 'color', type: 'string', label: 'Colour', group: 'appearance' },
      { name: 'imageUrl', type: 'string', label: 'Photo URL', group: 'content' },
      { name: 'title', type: 'string', label: 'Tooltip', group: 'content' },
      { name: 'index', type: 'number', label: 'Position in stack', group: 'layout' },
      { name: 'self', type: 'boolean', label: 'Current user', group: 'state' },
    ],
  },




  {
    name: 'OptionCard', label: 'Option card', category: 'Runs',
    snippet: '<Row gap={3}><OptionCard selected grow indicator="radio" onSelect={() => {}}><Text weight="medium">Survey first</Text><Text size="sm" tone="secondary">Find the journeys, then pick which to build.</Text></OptionCard><OptionCard selected={false} grow indicator="radio" onSelect={() => {}}><Text weight="medium">Build one</Text><Text size="sm" tone="secondary">Describe one journey and build it now.</Text></OptionCard></Row>',
    description: 'A selectable card: one of several options, or a row with a checkbox.',
    usage: 'Set `indicator="radio"` for one of a set, `"checkbox"` for any number.',
    props: [{ name: 'selected', type: 'boolean', label: 'Selected', group: 'state' }, { name: 'indicator', type: 'string', label: 'Indicator', group: 'appearance', options: opts('radio', 'checkbox') }, { name: 'grow', type: 'boolean', label: 'Grow', group: 'layout' }, { name: 'onPanel', type: 'boolean', label: 'On a panel', group: 'appearance' }, children],
  },
  {
    name: 'RunCard', label: 'Run card', category: 'Runs',
    snippet: "<RunCard mark={<IconTile size={52} tone=\"inverse\"><Icon name=\"gitBranch\" size={24} /></IconTile>} title=\"Northwind Pay\" facts={[{ label: 'northwind-labs/northwind-pay', mono: true }, { label: 'main', mono: true, icon: 'gitBranch' }]} phases={[{ key: 'analyse', label: 'Analyse', state: 'done' }, { key: 'build', label: 'Build', state: 'done' }, { key: 'review', label: 'Review', state: 'done' }, { key: 'publish', label: 'Publish', state: 'current', awaitingUser: true }, { key: 'done', label: 'Done', state: 'pending' }]} status={{ tone: 'turn', lead: 'Build passed.', text: 'Nothing is published until you choose Publish.' }} actions={<Button variant=\"primary\">Publish</Button>} />",
    description: 'The head of an agent run page: what is being imported, its progress, its status and the next action.',
    usage: 'One per run page, first. While the agent works, set `isLive` and `elapsedSinceMs`: the moving segment and the clock are the only working signal. Mark a step that waits on the person with `awaitingUser`. Put attempt counts in `status.text`.',
    props: [
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'mark', type: 'expression', label: 'Mark', group: 'content' },
      { name: 'facts', type: 'expression', label: 'Facts', group: 'content' },
      { name: 'summary', type: 'string', label: 'Summary', group: 'content' },
      { name: 'phases', type: 'expression', label: 'Phases', group: 'content' },
      { name: 'status', type: 'expression', label: 'Status', group: 'content' },
      { name: 'actions', type: 'expression', label: 'Actions', group: 'content' },
      { name: 'cancel', type: 'expression', label: 'Cancel button', group: 'content' },
      { name: 'isLive', type: 'boolean', label: 'Live', group: 'state' },
      { name: 'elapsedSinceMs', type: 'number', label: 'Started at (ms)', group: 'state' },
    ],
  },
  {
    name: 'RunProgress', label: 'Run progress', category: 'Runs',
    snippet: "<RunProgress isLive phases={[{ key: 'survey', label: 'Survey', state: 'done' }, { key: 'pick', label: 'Pick', state: 'current' }, { key: 'build', label: 'Build', state: 'pending' }, { key: 'ready', label: 'Ready', state: 'pending' }]} />",
    description: 'A run\'s phases as 4px segments with a label under each.',
    props: [{ name: 'phases', type: 'expression', label: 'Phases', group: 'content' }, { name: 'isLive', type: 'boolean', label: 'Live', group: 'state' }],
  },
  {
    name: 'Elapsed', label: 'Elapsed time', category: 'Runs',
    snippet: '<Elapsed sinceMs={1767225600000} />',
    description: 'Time since a moment, ticking each second, as m:ss.',
    props: [{ name: 'sinceMs', type: 'number', label: 'Since (ms)', group: 'content' }],
  },
  {
    name: 'ActivityLog', label: 'Activity log', category: 'Runs',
    snippet: "<ActivityLog isLive startedAt={0} entries={[{ kind: 'phase', id: '1', at: 2000, label: 'Cloning repository' }, { kind: 'message', id: '2', at: 9000, text: 'I will start with package.json and the src folder to find the component entry.' }, { kind: 'tool', id: '3', at: 11000, summary: 'Read package.json' }, { kind: 'tool', id: '4', at: 14000, icon: 'folder', summary: 'Listed src/ (24 files)' }]} />",
    description: 'The agent\'s activity as one stream, with times since the run started. Folds to one row when finished.',
    usage: 'Pass a `Composer` as `composer` while the agent can be told something. For a failed run set `defaultCollapsed={false}` so the reason stays on screen.',
    props: [
      { name: 'entries', type: 'expression', label: 'Entries', group: 'content' },
      { name: 'startedAt', type: 'number', label: 'Started at (ms)', group: 'content' },
      { name: 'isLive', type: 'boolean', label: 'Live', group: 'state' },
      { name: 'collapsed', type: 'boolean', label: 'Collapsed', group: 'state' },
      { name: 'defaultCollapsed', type: 'boolean', label: 'Collapsed when finished', group: 'state' },
      { name: 'composer', type: 'expression', label: 'Composer', group: 'content' },
      { name: 'emptyText', type: 'string', label: 'Empty text', group: 'content' },
      { name: 'maxHeight', type: 'number', label: 'Max height', group: 'layout' },
    ],
  },
  {
    name: 'Composer', label: 'Composer', category: 'Runs',
    snippet: '<Composer label="Message to the agent" placeholder="Tell the agent something, for example: the components are in packages/ui." value="" onChange={() => {}} onSubmit={() => {}} />',
    description: 'A message box on a grey well with a round send button. ⌘↩ sends.',
    props: [
      { name: 'placeholder', type: 'string', label: 'Placeholder', group: 'content' },
      { name: 'value', type: 'string', label: 'Value', group: 'content' },
      { name: 'label', type: 'string', label: 'Accessible label', group: 'content' },
      { name: 'error', type: 'string', label: 'Error', group: 'state' },
      { name: 'submitting', type: 'boolean', label: 'Sending', group: 'state' },
      { name: 'inset', type: 'boolean', label: 'Inset in a card', group: 'layout' },
      disabled,
    ],
  },
  {
    name: 'Notice', label: 'Notice', category: 'Runs',
    snippet: '<Notice tone="warning" title="RecipientPicker throws on mount." action={<Button size="sm">Exclude it</Button>}>useRecipients must be used inside RecipientsProvider. It will still publish, but may show an error on the canvas.</Notice>',
    description: 'A message on a white page: a white card with a round coloured badge.',
    usage: 'For run pages and import forms. Inside a card or panel, use Callout.',
    props: [
      { name: 'tone', type: 'string', label: 'Tone', group: 'appearance', options: opts('accent', 'success', 'warning', 'error') },
      { name: 'icon', type: 'string', label: 'Icon', group: 'appearance' },
      { name: 'title', type: 'string', label: 'Title', group: 'content' },
      { name: 'action', type: 'expression', label: 'Action', group: 'content' },
      children,
    ],
  },
  {
    name: 'FirstUseStep', label: 'First-use step', category: 'Runs',
    snippet: '<FirstUseStep heading="Add your design system" lede="Statecraft builds with your components. Connect the repo they live in." onBack={() => {}}><Text>Step content</Text></FirstUseStep>',
    description: 'A centred full-screen step with Back, a large title and a lede.',
    props: [{ name: 'heading', type: 'string', label: 'Heading', group: 'content' }, { name: 'lede', type: 'string', label: 'Lede', group: 'content' }, { name: 'width', type: 'number', label: 'Width', group: 'layout' }, children],
  },
  {
    name: 'ChoiceRow', label: 'Choice row', category: 'Runs',
    snippet: '<GroupedList><ChoiceRow mark={<IconTile size={36} tone="inverse"><Icon name="gitBranch" size={18} /></IconTile>} title="GitHub" status="statecraftapp" trailing={<Tag tone="success" pill>Connected</Tag>} onClick={() => {}} /></GroupedList>',
    description: 'A GroupedRow for a first-use source: a tile, a title, a status line and a chevron, or a static summary without onClick. Put it in a GroupedList.',
    props: [{ name: 'title', type: 'string', label: 'Title', group: 'content' }, { name: 'status', type: 'string', label: 'Status', group: 'content' }, disabled],
  },
  {
    name: 'ChoiceNote', label: 'Choice note', category: 'Runs',
    snippet: '<ChoiceNote>Public repos work without installing the GitHub App.</ChoiceNote>',
    description: 'An indented note under a list of choice rows.',
    props: [children],
  },
  {
    name: 'FolderPath', label: 'Folder path', category: 'Runs',
    snippet: '<FolderPath>/Users/priya/code/northwind-pay/packages/ui</FolderPath>',
    description: 'A monospace path that breaks anywhere.',
    props: [children],
  },
]

/** Text styles for the Text tool and the inspector's text-style switcher. */
export const typography: Array<{ label: string; snippet: string }> = [
  { label: 'Page title', snippet: '<Heading level={1}>Text</Heading>' },
  { label: 'Heading 2', snippet: '<Heading level={2}>Text</Heading>' },
  { label: 'Heading 3', snippet: '<Heading level={3}>Text</Heading>' },
  { label: 'Heading 4', snippet: '<Heading level={4}>Text</Heading>' },
  { label: 'Body', snippet: '<Text size="base">Text</Text>' },
  { label: 'Body secondary', snippet: '<Text size="base" tone="secondary">Text</Text>' },
  { label: 'Small', snippet: '<Text size="sm">Text</Text>' },
  { label: 'Small secondary', snippet: '<Text size="sm" tone="secondary">Text</Text>' },
  { label: 'Caption', snippet: '<Text size="xs" tone="secondary">Text</Text>' },
  { label: 'Mono', snippet: '<Text size="sm" mono>Text</Text>' },
  { label: 'Eyebrow', snippet: '<Eyebrow>Text</Eyebrow>' },
]

export const docs = `Statecraft's own UI library, built from src/ui in the Statecraft repo.

Compose screens from these components. Do not write class names or inline styles: every visual property is a prop.

- Layout: \`Stack\` (vertical) and \`Row\` (horizontal) with \`gap\` on the 4px spacing scale (\`gap={3}\` is 12px). Admin screens start with \`Page\` and \`PageHeader\`.
- Type: \`Heading\` for titles, \`Text\` for everything else, \`Eyebrow\` for small uppercase labels.
- Forms: wrap each control in \`Field\` so it gets a label and hint.
- One \`Button variant="primary"\` per view.
- Copy follows GOV.UK style: plain, short, sentence case.`
