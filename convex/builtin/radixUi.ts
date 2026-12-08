export const RADIX_UI_YAML = `name: Radix UI
# Self-contained: the @radix-ui/themes npm package is loaded from esm.sh at
# runtime, the themes stylesheet is pulled from the same CDN, and the Theme
# provider supplies appearance/accent/etc. via plain prop values.
source:
  npm: "@radix-ui/themes"
  version: "3.3.0"

# Named exports from @radix-ui/themes. Radix uses namespace-style exports
# (Table.Root, Table.Row, …) — listing just \`Table\` exposes the whole
# namespace object to react-live.
scope:
  - Theme
  - Box
  - Flex
  - Grid
  - Container
  - Section
  - Inset
  - Separator
  - Text
  - Heading
  - Blockquote
  - Code
  - Em
  - Strong
  - Quote
  - Kbd
  - Link
  - Button
  - IconButton
  - Spinner
  - TextField
  - TextArea
  - Checkbox
  - CheckboxGroup
  - CheckboxCards
  - Switch
  - RadioGroup
  - Radio
  - RadioCards
  - Slider
  - Select
  - SegmentedControl
  - Table
  - DataList
  - Avatar
  - Badge
  - Callout
  - Progress
  - Skeleton
  - TabNav
  - Tabs
  - Dialog
  - AlertDialog
  - Popover
  - HoverCard
  - Tooltip
  - DropdownMenu
  - ContextMenu
  - Reset
  - VisuallyHidden

# Binds the entire @radix-ui/themes module to \`RadixUI\` in scope so JSX can
# use \`<RadixUI.Box>\`, \`<RadixUI.Callout.Root>\` without listing every
# nested path above.
scopeNamespace: RadixUI

# Icons ship as a separate package. \`Icons.Heart3DFilled\` won't resolve
# through @radix-ui/themes; we load @radix-ui/react-icons alongside and expose
# it under the \`Icons\` namespace so snippets can reference e.g.
# \`<Icons.HeartFilledIcon />\` or list individual names in \`scope\`.
additionalModules:
  - npm: "@radix-ui/react-icons"
    version: "1.3.2"
    scopeNamespace: Icons

# Declaring both modes enables the host's mode toggle and tells the resolver
# to pre-evaluate every \`$mode\` marker (below) once per mode. Clicking the
# toggle swaps the resolved provider tree in place — no reload, no refetch.
themeModes:
  - light
  - dark

providers:
  - import: Theme
    props:
      # \`$mode\` is resolved at render time against the active theme mode.
      # Radix Themes's \`appearance\` prop takes "light" or "dark" — exactly
      # the shape the toggle flips between.
      appearance:
        $mode:
          light: light
          dark: dark
      accentColor: blue
      grayColor: slate
      radius: medium
      style:
        minHeight: "100%"
        padding: "1rem"
        backgroundColor: "var(--bg-primary)"
        fontFamily: "'Inter', system-ui, -apple-system, sans-serif"

# Radix Themes ships its design tokens in a single stylesheet. Loading it
# into each preview iframe styles the primitives consistently.
stylesheets:
  - "https://esm.sh/@radix-ui/themes@3.3.0/styles.css"

# Passthrough URLs exposed in snippet scope as \`assets.<name>\`. Reference
# them in JSX with \`<img src={assets.avatar} />\`. Names must be valid JS
# identifiers.
assets:
  - name: avatar
    url: "https://api.dicebear.com/7.x/personas/svg?seed=Milo"
  - name: landscape
    url: "https://picsum.photos/seed/statecraft/800/400"

tokens:
  # Radix's \`color\` prop accepts these exact names (lowercase). Keeping the
  # token key spelling in sync means the color-chip picker in the Properties
  # panel can write the token name verbatim and Radix will render it.
  colors:
    gray: "#8b8d98"
    red: "#e5484d"
    crimson: "#e93d82"
    pink: "#d6409f"
    purple: "#8e4ec6"
    violet: "#6e56cf"
    indigo: "#3e63dd"
    blue: "#0090ff"
    cyan: "#00a2c7"
    teal: "#12a594"
    green: "#30a46c"
    orange: "#f76b15"
    yellow: "#ffe629"
  spacing:
    "1": "4px"
    "2": "8px"
    "3": "12px"
    "4": "16px"
    "5": "24px"
    "6": "32px"
    "7": "40px"
    "8": "48px"
    "9": "64px"
  radii:
    None: "0"
    Small: "4px"
    Medium: "8px"
    Large: "12px"
    Full: "9999px"
  fontFamilies:
    Sans: "'Inter', system-ui, -apple-system, sans-serif"
    Mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
  fontSizes:
    "1": "12px"
    "2": "14px"
    "3": "16px"
    "4": "18px"
    "5": "20px"
    "6": "24px"
    "7": "28px"
    "8": "35px"
    "9": "60px"
  fontWeights:
    Light: "300"
    Regular: "400"
    Medium: "500"
    Bold: "700"
  lineHeights:
    Tight: "1.2"
    Normal: "1.5"
    Loose: "1.75"
  letterSpacing:
    Tight: "-0.02em"
    Normal: "0"
    Wide: "0.05em"
  shadows:
    "1": "0 1px 2px rgba(0,0,0,0.08)"
    "2": "0 2px 4px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)"
    "3": "0 4px 8px rgba(0,0,0,0.1), 0 2px 4px rgba(0,0,0,0.06)"
    "4": "0 10px 20px rgba(0,0,0,0.12), 0 3px 6px rgba(0,0,0,0.08)"
    "5": "0 20px 40px rgba(0,0,0,0.15), 0 6px 12px rgba(0,0,0,0.1)"
  zIndex:
    Base: "0"
    Dropdown: "100"
    Sticky: "200"
    Overlay: "300"
    Modal: "400"
    Tooltip: "500"
  durations:
    Fast: "120ms"
    Normal: "200ms"
    Slow: "320ms"
  easings:
    Standard: "cubic-bezier(0.4, 0, 0.2, 1)"
    Decelerate: "cubic-bezier(0, 0, 0.2, 1)"
    Accelerate: "cubic-bezier(0.4, 0, 1, 1)"
  # Radix Themes's built-in responsive breakpoints. Declaring them here lets
  # the Properties panel render a breakpoint tab strip on any prop flagged
  # \`responsive: true\`. \`initial\` is the mobile-first base that collapses
  # back to scalar when it's the only tab with a value — matches Radix's own
  # \`{ initial: …, md: … }\` convention.
  breakpoints:
    initial: "0px"
    xs: "520px"
    sm: "768px"
    md: "1024px"
    lg: "1280px"
    xl: "1640px"

components:
  # --- Layout & Containers ---
  - label: Box
    tagName: Box
    category: Layout
    snippet: |
        <Box p="3">

        </Box>
    props:
      - name: p
        type: token
        label: Padding
        tokenKind: spacing
        responsive: true
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height
      - name: children
        type: expression
        label: Content (JSX)
  - label: Flex
    tagName: Flex
    category: Layout
    description: Flexbox layout primitive — direction, gap, alignment.
    docsUrl: "https://www.radix-ui.com/themes/docs/components/flex"
    snippet: |
        <Flex gap="3" align="center">

        </Flex>
    props:
      - name: direction
        type: string
        label: Direction
        responsive: true
        iconOptions:
          - { value: "row", iconKey: arrow-right, title: Row }
          - { value: "column", iconKey: arrow-down, title: Column }
          - { value: "row-reverse", iconKey: arrow-left, title: Row Reverse }
          - { value: "column-reverse", iconKey: arrow-up, title: Column Reverse }
      - name: gap
        type: token
        label: Gap
        tokenKind: spacing
        responsive: true
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: "start" }
          - { label: Center, value: "center" }
          - { label: End, value: "end" }
          - { label: Baseline, value: "baseline" }
          - { label: Stretch, value: "stretch" }
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: "start" }
          - { label: Center, value: "center" }
          - { label: End, value: "end" }
          - { label: Between, value: "between" }
      - name: wrap
        type: string
        label: Wrap
        options:
          - { label: Nowrap, value: "nowrap" }
          - { label: Wrap, value: "wrap" }
          - { label: Wrap-reverse, value: "wrap-reverse" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Grid
    tagName: Grid
    category: Layout
    snippet: |
        <Grid columns="3" gap="3">

        </Grid>
    props:
      - name: columns
        type: string
        label: Columns
      - name: rows
        type: string
        label: Rows
      - name: gap
        type: token
        label: Gap
        tokenKind: spacing
        responsive: true
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: "start" }
          - { label: Center, value: "center" }
          - { label: End, value: "end" }
          - { label: Stretch, value: "stretch" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Container
    tagName: Container
    category: Layout
    snippet: |
        <Container size="3">

        </Container>
    props:
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Section
    tagName: Section
    category: Layout
    snippet: |
        <Section size="2">

        </Section>
    props:
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card
    tagName: Card
    category: Layout
    snippet: |
        <Card>
          <Text as="div" size="2" weight="bold">Card title</Text>
          <Text as="div" color="gray" size="2">Card body.</Text>
        </Card>
    props:
      - name: size
        type: string
        label: Size (1-5)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Surface, value: "surface" }
          - { label: Classic, value: "classic" }
          - { label: Ghost, value: "ghost" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Inset
    tagName: Inset
    category: Layout
    snippet: |
        <Inset side="top" pb="current">
          <img src={assets.landscape} style={{ display: "block", width: "100%" }} />
        </Inset>
    props:
      - name: side
        type: string
        label: Side
        options:
          - { label: All, value: "all" }
          - { label: Top, value: "top" }
          - { label: Bottom, value: "bottom" }
          - { label: Left, value: "left" }
          - { label: Right, value: "right" }
      - name: clip
        type: string
        label: Clip
        options:
          - { label: Border-box, value: "border-box" }
          - { label: Padding-box, value: "padding-box" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Theme
    tagName: Theme
    category: Layout
    snippet: |
        <Theme accentColor="indigo" radius="medium">

        </Theme>
    props:
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Light, value: "light" }
          - { label: Dark, value: "dark" }
          - { label: Inherit, value: "inherit" }
      - name: accentColor
        type: color
        label: Accent color
      - name: grayColor
        type: string
        label: Gray color
        options:
          - { label: Gray, value: "gray" }
          - { label: Mauve, value: "mauve" }
          - { label: Slate, value: "slate" }
          - { label: Sage, value: "sage" }
          - { label: Olive, value: "olive" }
          - { label: Sand, value: "sand" }
          - { label: Auto, value: "auto" }
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: scaling
        type: string
        label: Scaling
        options:
          - { label: 90%, value: "90%" }
          - { label: 95%, value: "95%" }
          - { label: 100%, value: "100%" }
          - { label: 105%, value: "105%" }
          - { label: 110%, value: "110%" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Separator
    tagName: Separator
    category: Layout
    snippet: <Separator size="4" />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: "horizontal" }
          - { label: Vertical, value: "vertical" }
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: color
        type: color
        label: Color

  # --- Typography ---
  - label: Text
    tagName: Text
    category: Typography
    snippet: <Text as="p">Text content</Text>
    props:
      - name: as
        type: string
        label: Element
        options:
          - { label: Span, value: "span" }
          - { label: Div, value: "div" }
          - { label: Label, value: "label" }
          - { label: P, value: "p" }
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Light, value: "light" }
          - { label: Regular, value: "regular" }
          - { label: Medium, value: "medium" }
          - { label: Bold, value: "bold" }
      - name: color
        type: color
        label: Color
      - name: align
        type: string
        label: Align
        iconOptions:
          - { value: "left", iconKey: text-align-left, title: Left }
          - { value: "center", iconKey: text-align-center, title: Center }
          - { value: "right", iconKey: text-align-right, title: Right }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Heading
    tagName: Heading
    category: Typography
    snippet: <Heading size="6">Heading</Heading>
    props:
      - name: as
        type: string
        label: Element
        options:
          - { label: H1, value: "h1" }
          - { label: H2, value: "h2" }
          - { label: H3, value: "h3" }
          - { label: H4, value: "h4" }
          - { label: H5, value: "h5" }
          - { label: H6, value: "h6" }
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Light, value: "light" }
          - { label: Regular, value: "regular" }
          - { label: Medium, value: "medium" }
          - { label: Bold, value: "bold" }
      - name: color
        type: color
        label: Color
      - name: align
        type: string
        label: Align
        iconOptions:
          - { value: "left", iconKey: text-align-left, title: Left }
          - { value: "center", iconKey: text-align-center, title: Center }
          - { value: "right", iconKey: text-align-right, title: Right }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Code
    tagName: Code
    category: Typography
    snippet: <Code>console.log()</Code>
    props:
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
          - { label: Outline, value: "outline" }
          - { label: Ghost, value: "ghost" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Blockquote
    tagName: Blockquote
    category: Typography
    snippet: <Blockquote>Quoted text.</Blockquote>
    props:
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Em
    tagName: Em
    category: Typography
    snippet: <Em>emphasis</Em>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Strong
    tagName: Strong
    category: Typography
    snippet: <Strong>strong</Strong>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Quote
    tagName: Quote
    category: Typography
    snippet: <Quote>inline quote</Quote>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Kbd
    tagName: Kbd
    category: Typography
    snippet: <Kbd>Shift + Tab</Kbd>
    props:
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Link
    tagName: Link
    category: Typography
    snippet: <Link href="#">Link text</Link>
    props:
      - name: href
        type: string
        label: URL
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Light, value: "light" }
          - { label: Regular, value: "regular" }
          - { label: Medium, value: "medium" }
          - { label: Bold, value: "bold" }
      - name: color
        type: color
        label: Color
      - name: underline
        type: string
        label: Underline
        options:
          - { label: Auto, value: "auto" }
          - { label: Always, value: "always" }
          - { label: Hover, value: "hover" }
          - { label: "None", value: "none" }
      - name: children
        type: expression
        label: Content (JSX)

  # --- Buttons & Actions ---
  - label: Button
    tagName: Button
    category: Buttons
    description: Accent-colored button with the full Radix variant system.
    docsUrl: "https://www.radix-ui.com/themes/docs/components/button"
    snippet: <Button>Button</Button>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
          - { label: Surface, value: "surface" }
          - { label: Outline, value: "outline" }
          - { label: Ghost, value: "ghost" }
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: loading
        type: boolean
        label: Loading
      - name: children
        type: expression
        label: Button text
  - label: IconButton
    tagName: IconButton
    category: Buttons
    docsUrl: "https://www.radix-ui.com/themes/docs/components/icon-button"
    snippet: |
        <IconButton>
          <Icons.HeartIcon />
        </IconButton>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
          - { label: Surface, value: "surface" }
          - { label: Outline, value: "outline" }
          - { label: Ghost, value: "ghost" }
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: loading
        type: boolean
        label: Loading
      - name: children
        type: icon
        label: Icon
        iconSource: Icons
  - label: Spinner
    tagName: Spinner
    category: Buttons
    snippet: <Spinner size="2" />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: loading
        type: boolean
        label: Loading
      - name: children
        type: expression
        label: Content (JSX)

  # --- Inputs & Forms ---
  - label: TextField
    tagName: TextField.Root
    category: Forms
    snippet: <TextField.Root placeholder="Search..." />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
  - label: TextField.Slot
    tagName: TextField.Slot
    category: Forms
    snippet: |
        <TextField.Slot side="left">
          <Icons.MagnifyingGlassIcon />
        </TextField.Slot>
    props:
      - name: side
        type: string
        label: Side
        options:
          - { label: Left, value: "left" }
          - { label: Right, value: "right" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: TextArea
    tagName: TextArea
    category: Forms
    snippet: <TextArea placeholder="Enter text..." />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: placeholder
        type: string
        label: Placeholder
      - name: resize
        type: string
        label: Resize
        options:
          - { label: "None", value: "none" }
          - { label: Vertical, value: "vertical" }
          - { label: Horizontal, value: "horizontal" }
          - { label: Both, value: "both" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox defaultChecked />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: disabled
        type: boolean
        label: Disabled
  - label: Checkbox Group
    tagName: CheckboxGroup.Root
    category: Forms
    snippet: |
        <CheckboxGroup.Root defaultValue={["1"]}>
          <CheckboxGroup.Item value="1">Option 1</CheckboxGroup.Item>
          <CheckboxGroup.Item value="2">Option 2</CheckboxGroup.Item>
        </CheckboxGroup.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: defaultValue
        type: expression
        label: Default value
      - name: children
        type: expression
        label: Content (JSX)
  - label: CheckboxGroup.Item
    tagName: CheckboxGroup.Item
    category: Forms
    snippet: <CheckboxGroup.Item value="1">Option</CheckboxGroup.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Checkbox Cards
    tagName: CheckboxCards.Root
    category: Forms
    snippet: |
        <CheckboxCards.Root columns="2" defaultValue={["1"]}>
          <CheckboxCards.Item value="1">Option 1</CheckboxCards.Item>
          <CheckboxCards.Item value="2">Option 2</CheckboxCards.Item>
        </CheckboxCards.Root>
    props:
      - name: columns
        type: string
        label: Columns
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: CheckboxCards.Item
    tagName: CheckboxCards.Item
    category: Forms
    snippet: <CheckboxCards.Item value="1">Option</CheckboxCards.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch defaultChecked />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio Group
    tagName: RadioGroup.Root
    category: Forms
    snippet: |
        <RadioGroup.Root defaultValue="1">
          <RadioGroup.Item value="1">Option 1</RadioGroup.Item>
          <RadioGroup.Item value="2">Option 2</RadioGroup.Item>
        </RadioGroup.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: defaultValue
        type: string
        label: Default value
      - name: children
        type: expression
        label: Content (JSX)
  - label: RadioGroup.Item
    tagName: RadioGroup.Item
    category: Forms
    snippet: <RadioGroup.Item value="1">Option</RadioGroup.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="1" defaultChecked />
    props:
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: color
        type: color
        label: Color
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio Cards
    tagName: RadioCards.Root
    category: Forms
    snippet: |
        <RadioCards.Root columns="2" defaultValue="1">
          <RadioCards.Item value="1">Option 1</RadioCards.Item>
          <RadioCards.Item value="2">Option 2</RadioCards.Item>
        </RadioCards.Root>
    props:
      - name: columns
        type: string
        label: Columns
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: RadioCards.Item
    tagName: RadioCards.Item
    category: Forms
    snippet: <RadioCards.Item value="1">Option</RadioCards.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={[50]} />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: defaultValue
        type: expression
        label: Default value
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: disabled
        type: boolean
        label: Disabled
  - label: Select
    tagName: Select.Root
    category: Forms
    snippet: |
        <Select.Root defaultValue="apple">
          <Select.Trigger />
          <Select.Content>
            <Select.Item value="apple">Apple</Select.Item>
            <Select.Item value="orange">Orange</Select.Item>
          </Select.Content>
        </Select.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: defaultValue
        type: string
        label: Default value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Select.Trigger
    tagName: Select.Trigger
    category: Forms
    snippet: <Select.Trigger placeholder="Pick one" />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
          - { label: Ghost, value: "ghost" }
      - name: placeholder
        type: string
        label: Placeholder
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: color
        type: color
        label: Color
  - label: Select.Content
    tagName: Select.Content
    category: Forms
    snippet: |
        <Select.Content>
          <Select.Item value="a">Item A</Select.Item>
        </Select.Content>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Select.Item
    tagName: Select.Item
    category: Forms
    snippet: <Select.Item value="a">Item A</Select.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Segmented Control
    tagName: SegmentedControl.Root
    category: Forms
    snippet: |
        <SegmentedControl.Root defaultValue="inbox">
          <SegmentedControl.Item value="inbox">Inbox</SegmentedControl.Item>
          <SegmentedControl.Item value="drafts">Drafts</SegmentedControl.Item>
        </SegmentedControl.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Surface, value: "surface" }
          - { label: Classic, value: "classic" }
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: defaultValue
        type: string
        label: Default value
      - name: children
        type: expression
        label: Content (JSX)
  - label: SegmentedControl.Item
    tagName: SegmentedControl.Item
    category: Forms
    snippet: <SegmentedControl.Item value="inbox">Inbox</SegmentedControl.Item>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)

  # --- Data display ---
  - label: Table
    tagName: Table.Root
    category: Data
    snippet: |
        <Table.Root>
          <Table.Header>
            <Table.Row>
              <Table.ColumnHeaderCell>Name</Table.ColumnHeaderCell>
              <Table.ColumnHeaderCell>Email</Table.ColumnHeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            <Table.Row>
              <Table.RowHeaderCell>Ada</Table.RowHeaderCell>
              <Table.Cell>ada@example.com</Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Surface, value: "surface" }
          - { label: Ghost, value: "ghost" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.Header
    tagName: Table.Header
    category: Data
    snippet: |
        <Table.Header>
          <Table.Row>
            <Table.ColumnHeaderCell>Header</Table.ColumnHeaderCell>
          </Table.Row>
        </Table.Header>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.Body
    tagName: Table.Body
    category: Data
    snippet: |
        <Table.Body>
          <Table.Row>
            <Table.Cell>Cell</Table.Cell>
          </Table.Row>
        </Table.Body>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.Row
    tagName: Table.Row
    category: Data
    snippet: |
        <Table.Row>
          <Table.Cell>Cell</Table.Cell>
        </Table.Row>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.ColumnHeaderCell
    tagName: Table.ColumnHeaderCell
    category: Data
    snippet: <Table.ColumnHeaderCell>Header</Table.ColumnHeaderCell>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.RowHeaderCell
    tagName: Table.RowHeaderCell
    category: Data
    snippet: <Table.RowHeaderCell>Row header</Table.RowHeaderCell>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table.Cell
    tagName: Table.Cell
    category: Data
    snippet: <Table.Cell>Cell</Table.Cell>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Data List
    tagName: DataList.Root
    category: Data
    snippet: |
        <DataList.Root>
          <DataList.Item>
            <DataList.Label>Status</DataList.Label>
            <DataList.Value>Active</DataList.Value>
          </DataList.Item>
        </DataList.Root>
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: "horizontal" }
          - { label: Vertical, value: "vertical" }
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: DataList.Item
    tagName: DataList.Item
    category: Data
    snippet: |
        <DataList.Item>
          <DataList.Label>Label</DataList.Label>
          <DataList.Value>Value</DataList.Value>
        </DataList.Item>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DataList.Label
    tagName: DataList.Label
    category: Data
    snippet: <DataList.Label>Label</DataList.Label>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DataList.Value
    tagName: DataList.Value
    category: Data
    snippet: <DataList.Value>Value</DataList.Value>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar src={assets.avatar} fallback="A" />
    props:
      - name: size
        type: string
        label: Size (1-9)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
          - { label: "7", value: "7" }
          - { label: "8", value: "8" }
          - { label: "9", value: "9" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: src
        type: string
        label: Image URL
      - name: fallback
        type: string
        label: Fallback
  - label: Badge
    tagName: Badge
    category: Data
    snippet: <Badge color="green">Active</Badge>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
          - { label: Surface, value: "surface" }
          - { label: Outline, value: "outline" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: children
        type: expression
        label: Label
  - label: Callout
    tagName: Callout.Root
    category: Data
    snippet: |
        <Callout.Root>
          <Callout.Icon>
            <Icons.InfoCircledIcon />
          </Callout.Icon>
          <Callout.Text>You will need admin privileges to install.</Callout.Text>
        </Callout.Root>
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Soft, value: "soft" }
          - { label: Surface, value: "surface" }
          - { label: Outline, value: "outline" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Callout.Icon
    tagName: Callout.Icon
    category: Data
    snippet: |
        <Callout.Icon>
          <Icons.InfoCircledIcon />
        </Callout.Icon>
    props:
      - name: children
        type: icon
        label: Icon
        iconSource: Icons
  - label: Callout.Text
    tagName: Callout.Text
    category: Data
    snippet: <Callout.Text>Callout message.</Callout.Text>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Progress
    tagName: Progress
    category: Data
    snippet: <Progress value={60} />
    props:
      - name: size
        type: string
        label: Size (1-3)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Classic, value: "classic" }
          - { label: Surface, value: "surface" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
        options:
          - { label: "None", value: "none" }
          - { label: Small, value: "small" }
          - { label: Medium, value: "medium" }
          - { label: Large, value: "large" }
          - { label: Full, value: "full" }
      - name: value
        type: number
        label: Value (0-100)
  - label: Skeleton
    tagName: Skeleton
    category: Data
    snippet: <Skeleton width="100%" height="20px" />
    props:
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height
      - name: loading
        type: boolean
        label: Loading
      - name: children
        type: expression
        label: Content (JSX)

  # --- Navigation ---
  - label: Tab Nav
    tagName: TabNav.Root
    category: Navigation
    snippet: |
        <TabNav.Root>
          <TabNav.Link href="#" active>Account</TabNav.Link>
          <TabNav.Link href="#">Settings</TabNav.Link>
        </TabNav.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TabNav.Link
    tagName: TabNav.Link
    category: Navigation
    snippet: <TabNav.Link href="#">Link</TabNav.Link>
    props:
      - name: href
        type: string
        label: URL
      - name: active
        type: boolean
        label: Active
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tabs
    tagName: Tabs.Root
    category: Navigation
    snippet: |
        <Tabs.Root defaultValue="account">
          <Tabs.List>
            <Tabs.Trigger value="account">Account</Tabs.Trigger>
            <Tabs.Trigger value="settings">Settings</Tabs.Trigger>
          </Tabs.List>
          <Tabs.Content value="account">Account content</Tabs.Content>
          <Tabs.Content value="settings">Settings content</Tabs.Content>
        </Tabs.Root>
    props:
      - name: defaultValue
        type: string
        label: Default value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tabs.List
    tagName: Tabs.List
    category: Navigation
    snippet: |
        <Tabs.List>
          <Tabs.Trigger value="a">Tab A</Tabs.Trigger>
        </Tabs.List>
    props:
      - name: size
        type: string
        label: Size (1-2)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tabs.Trigger
    tagName: Tabs.Trigger
    category: Navigation
    snippet: <Tabs.Trigger value="a">Tab A</Tabs.Trigger>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tabs.Content
    tagName: Tabs.Content
    category: Navigation
    snippet: <Tabs.Content value="a">Content</Tabs.Content>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)

  # --- Feedback & overlays ---
  - label: Dialog
    tagName: Dialog.Root
    category: Overlays
    snippet: |
        <Dialog.Root>
          <Dialog.Trigger>
            <Button>Open dialog</Button>
          </Dialog.Trigger>
          <Dialog.Content maxWidth="450px">
            <Dialog.Title>Edit profile</Dialog.Title>
            <Dialog.Description>Make changes to your profile.</Dialog.Description>
            <Flex gap="3" mt="4" justify="end">
              <Dialog.Close>
                <Button variant="soft" color="gray">Cancel</Button>
              </Dialog.Close>
              <Dialog.Close>
                <Button>Save</Button>
              </Dialog.Close>
            </Flex>
          </Dialog.Content>
        </Dialog.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog.Trigger
    tagName: Dialog.Trigger
    category: Overlays
    snippet: |
        <Dialog.Trigger>
          <Button>Open</Button>
        </Dialog.Trigger>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog.Content
    tagName: Dialog.Content
    category: Overlays
    snippet: |
        <Dialog.Content maxWidth="450px">

        </Dialog.Content>
    props:
      - name: size
        type: string
        label: Size (1-4)
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: maxWidth
        type: string
        label: Max width
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog.Title
    tagName: Dialog.Title
    category: Overlays
    snippet: <Dialog.Title>Title</Dialog.Title>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog.Description
    tagName: Dialog.Description
    category: Overlays
    snippet: <Dialog.Description>Description</Dialog.Description>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog.Close
    tagName: Dialog.Close
    category: Overlays
    snippet: |
        <Dialog.Close>
          <Button>Close</Button>
        </Dialog.Close>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Alert Dialog
    tagName: AlertDialog.Root
    category: Overlays
    snippet: |
        <AlertDialog.Root>
          <AlertDialog.Trigger>
            <Button color="red">Delete</Button>
          </AlertDialog.Trigger>
          <AlertDialog.Content maxWidth="450px">
            <AlertDialog.Title>Delete item</AlertDialog.Title>
            <AlertDialog.Description>This action cannot be undone.</AlertDialog.Description>
            <Flex gap="3" mt="4" justify="end">
              <AlertDialog.Cancel>
                <Button variant="soft" color="gray">Cancel</Button>
              </AlertDialog.Cancel>
              <AlertDialog.Action>
                <Button color="red">Delete</Button>
              </AlertDialog.Action>
            </Flex>
          </AlertDialog.Content>
        </AlertDialog.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AlertDialog.Content
    tagName: AlertDialog.Content
    category: Overlays
    snippet: |
        <AlertDialog.Content maxWidth="450px">

        </AlertDialog.Content>
    props:
      - name: maxWidth
        type: string
        label: Max width
      - name: children
        type: expression
        label: Content (JSX)
  - label: AlertDialog.Title
    tagName: AlertDialog.Title
    category: Overlays
    snippet: <AlertDialog.Title>Title</AlertDialog.Title>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AlertDialog.Description
    tagName: AlertDialog.Description
    category: Overlays
    snippet: <AlertDialog.Description>Description</AlertDialog.Description>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AlertDialog.Cancel
    tagName: AlertDialog.Cancel
    category: Overlays
    snippet: |
        <AlertDialog.Cancel>
          <Button variant="soft" color="gray">Cancel</Button>
        </AlertDialog.Cancel>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AlertDialog.Action
    tagName: AlertDialog.Action
    category: Overlays
    snippet: |
        <AlertDialog.Action>
          <Button color="red">Confirm</Button>
        </AlertDialog.Action>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popover
    tagName: Popover.Root
    category: Overlays
    snippet: |
        <Popover.Root>
          <Popover.Trigger>
            <Button variant="soft">Comment</Button>
          </Popover.Trigger>
          <Popover.Content width="360px">
            <TextArea placeholder="Write a comment..." />
          </Popover.Content>
        </Popover.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popover.Content
    tagName: Popover.Content
    category: Overlays
    snippet: |
        <Popover.Content width="360px">

        </Popover.Content>
    props:
      - name: width
        type: string
        label: Width
      - name: children
        type: expression
        label: Content (JSX)
  - label: Hover Card
    tagName: HoverCard.Root
    category: Overlays
    snippet: |
        <HoverCard.Root>
          <HoverCard.Trigger>
            <Link href="#">@radix</Link>
          </HoverCard.Trigger>
          <HoverCard.Content width="300px">
            <Text size="2">Radix Themes preview card.</Text>
          </HoverCard.Content>
        </HoverCard.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: HoverCard.Content
    tagName: HoverCard.Content
    category: Overlays
    snippet: |
        <HoverCard.Content width="300px">

        </HoverCard.Content>
    props:
      - name: width
        type: string
        label: Width
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    snippet: |
        <Tooltip content="Add to library">
          <IconButton>
            <Icons.PlusIcon />
          </IconButton>
        </Tooltip>
    props:
      - name: content
        type: string
        label: Tooltip text
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dropdown Menu
    tagName: DropdownMenu.Root
    category: Overlays
    snippet: |
        <DropdownMenu.Root>
          <DropdownMenu.Trigger>
            <Button variant="soft">Options</Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Item>Edit</DropdownMenu.Item>
            <DropdownMenu.Item>Duplicate</DropdownMenu.Item>
            <DropdownMenu.Separator />
            <DropdownMenu.Item color="red">Delete</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DropdownMenu.Content
    tagName: DropdownMenu.Content
    category: Overlays
    snippet: |
        <DropdownMenu.Content>
          <DropdownMenu.Item>Item</DropdownMenu.Item>
        </DropdownMenu.Content>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: DropdownMenu.Item
    tagName: DropdownMenu.Item
    category: Overlays
    snippet: <DropdownMenu.Item>Item</DropdownMenu.Item>
    props:
      - name: color
        type: color
        label: Color
      - name: shortcut
        type: string
        label: Shortcut
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: DropdownMenu.Label
    tagName: DropdownMenu.Label
    category: Overlays
    snippet: <DropdownMenu.Label>Section</DropdownMenu.Label>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DropdownMenu.Separator
    tagName: DropdownMenu.Separator
    category: Overlays
    snippet: <DropdownMenu.Separator />
    props: []
  - label: Context Menu
    tagName: ContextMenu.Root
    category: Overlays
    snippet: |
        <ContextMenu.Root>
          <ContextMenu.Trigger>
            <Card style={{ padding: "32px" }}>Right-click here</Card>
          </ContextMenu.Trigger>
          <ContextMenu.Content>
            <ContextMenu.Item>Edit</ContextMenu.Item>
            <ContextMenu.Item color="red">Delete</ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu.Root>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: ContextMenu.Content
    tagName: ContextMenu.Content
    category: Overlays
    snippet: |
        <ContextMenu.Content>
          <ContextMenu.Item>Item</ContextMenu.Item>
        </ContextMenu.Content>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: "solid" }
          - { label: Soft, value: "soft" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: ContextMenu.Item
    tagName: ContextMenu.Item
    category: Overlays
    snippet: <ContextMenu.Item>Item</ContextMenu.Item>
    props:
      - name: color
        type: color
        label: Color
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)

  # --- Utility ---
  - label: Reset
    tagName: Reset
    category: Utility
    snippet: |
        <Reset>
          <button>Unstyled button</button>
        </Reset>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Visually Hidden
    tagName: VisuallyHidden
    category: Utility
    snippet: <VisuallyHidden>Screen-reader only</VisuallyHidden>
    props:
      - name: children
        type: expression
        label: Content (JSX)
`;
