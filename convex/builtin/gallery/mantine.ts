export const MANTINE_YAML = `name: Mantine
# Mantine v7 — React components + hooks with a CSS-variables theme system.
# v7 moved off emotion onto CSS variables, so no emotion styleCache needed.
# Mantine ships its styles as a single CSS file which we load into every
# preview iframe. The MantineProvider supplies the theme and color scheme.
#
# Scope note: only @mantine/core is loaded. Date components (DateInput,
# DatePicker, Calendar, …) live in the separate @mantine/dates package and
# the notifications *system* in @mantine/notifications, so neither is
# surfaced here. Compound parts use dot-notation (Tabs.Tab, Card.Section,
# Accordion.Item, Grid.Col, …) — only the parent export is listed in
# \`scope\`; the parts resolve as properties of it.
source:
  npm: "@mantine/core"
  version: "7.17.3"
  # Mantine's \`@mantine/hooks\` peer needs to match the core version exactly,
  # otherwise esm.sh will pull a different major and the useMantineTheme
  # hook context breaks. Pinning keeps both in lockstep.
  deps:
    "@mantine/hooks": "7.17.3"

scope:
  - MantineProvider
  # Layout
  - AppShell
  - AspectRatio
  - Center
  - Container
  - Flex
  - Grid
  - Group
  - SimpleGrid
  - Space
  - Stack
  - ScrollArea
  - Box
  # Typography
  - Blockquote
  - Code
  - Highlight
  - List
  - Mark
  - Text
  - Title
  - TypographyStylesProvider
  # Buttons
  - ActionIcon
  - Button
  - CloseButton
  - CopyButton
  - FileButton
  - UnstyledButton
  # Inputs
  - Autocomplete
  - Checkbox
  - Chip
  - ColorInput
  - ColorPicker
  - Fieldset
  - FileInput
  - Input
  - InputBase
  - JsonInput
  - NativeSelect
  - NumberInput
  - PasswordInput
  - PinInput
  - Pill
  - PillsInput
  - Radio
  - Rating
  - AngleSlider
  - SegmentedControl
  - Select
  - Slider
  - RangeSlider
  - Switch
  - TextInput
  - Textarea
  - MultiSelect
  - TagsInput
  - Combobox
  # Data display
  - Accordion
  - Avatar
  - BackgroundImage
  - Badge
  - Card
  - ColorSwatch
  - Image
  - Indicator
  - Kbd
  - NumberFormatter
  - Paper
  - Spoiler
  - Table
  - ThemeIcon
  - Timeline
  - Tree
  # Navigation
  - Anchor
  - Breadcrumbs
  - Burger
  - NavLink
  - Pagination
  - Stepper
  - Tabs
  # Feedback
  - Alert
  - Loader
  - Notification
  - Progress
  - RingProgress
  - SemiCircleProgress
  - Skeleton
  # Overlay
  - Affix
  - Dialog
  - Drawer
  - HoverCard
  - LoadingOverlay
  - Menu
  - Modal
  - Overlay
  - Popover
  - Tooltip
  # Misc
  - Collapse
  - Divider
  - FocusTrap
  - Portal
  - Transition
  - VisuallyHidden

scopeNamespace: Mantine

themeModes:
  - light
  - dark

providers:
  - import: MantineProvider
    props:
      defaultColorScheme:
        $mode:
          light: light
          dark: dark

stylesheets:
  - "https://esm.sh/@mantine/core@7.17.3/styles.css"

tokens:
  colors:
    gray: "#868e96"
    red: "#fa5252"
    pink: "#e64980"
    grape: "#be4bdb"
    violet: "#7950f2"
    indigo: "#4c6ef5"
    blue: "#228be6"
    cyan: "#15aabf"
    teal: "#12b886"
    green: "#40c057"
    lime: "#82c91e"
    yellow: "#fab005"
    orange: "#fd7e14"
  spacing:
    Xs: "10px"
    Sm: "12px"
    Md: "16px"
    Lg: "20px"
    Xl: "32px"
  radii:
    Xs: "2px"
    Sm: "4px"
    Md: "8px"
    Lg: "16px"
    Xl: "32px"
  fontSizes:
    Xs: "12px"
    Sm: "14px"
    Md: "16px"
    Lg: "18px"
    Xl: "20px"
  shadows:
    Xs: "0 1px 3px rgba(0,0,0,0.05)"
    Sm: "0 2px 4px rgba(0,0,0,0.05)"
    Md: "0 4px 6px rgba(0,0,0,0.05)"
    Lg: "0 8px 16px rgba(0,0,0,0.1)"

components:
  # ============================ Layout ============================
  - label: AppShell
    tagName: AppShell
    category: Layout
    description: Responsive app frame with header / navbar / aside / footer slots.
    docsUrl: "https://mantine.dev/core/app-shell/"
    snippet: |
      <AppShell padding="md" header={{ height: 56 }}>
          <AppShell.Header p="sm">Header</AppShell.Header>
          <AppShell.Main>Main content</AppShell.Main>
        </AppShell>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: string
        label: Padding

  - label: AspectRatio
    tagName: AspectRatio
    category: Layout
    snippet: |
      <AspectRatio ratio={16 / 9}>

        </AspectRatio>
    props:
      - name: children
        type: expression
        label: Content
      - name: ratio
        type: number
        label: Ratio

  - label: Center
    tagName: Center
    category: Layout
    snippet: |
      <Center h={120}>

        </Center>
    props:
      - name: children
        type: expression
        label: Content
      - name: inline
        type: boolean
        label: Inline

  - label: Container
    tagName: Container
    category: Layout
    snippet: |
      <Container size="md">

        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
      - name: fluid
        type: boolean
        label: Fluid

  - label: Flex
    tagName: Flex
    category: Layout
    snippet: |
      <Flex gap="md" align="center" justify="flex-start">

        </Flex>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: string
        label: Gap
      - name: justify
        type: string
        label: Justify
      - name: align
        type: string
        label: Align
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: wrap
        type: string
        label: Wrap
        options:
          - { label: Wrap, value: wrap }
          - { label: No wrap, value: nowrap }

  - label: Grid
    tagName: Grid
    category: Layout
    snippet: |
      <Grid gutter="md">
          <Grid.Col span={6}>One</Grid.Col>
          <Grid.Col span={6}>Two</Grid.Col>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: gutter
        type: string
        label: Gutter
      - name: columns
        type: number
        label: Columns

  - label: Grid.Col
    tagName: Grid.Col
    category: Layout
    snippet: <Grid.Col span={6}>Column</Grid.Col>
    props:
      - name: children
        type: expression
        label: Content
      - name: span
        type: number
        label: Span
      - name: offset
        type: number
        label: Offset

  - label: Group
    tagName: Group
    category: Layout
    description: Horizontal flex row with consistent gap and alignment.
    snippet: |
      <Group gap="sm">

        </Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Flex start, value: flex-start }
          - { label: Center, value: center }
          - { label: Flex end, value: flex-end }
          - { label: Space between, value: space-between }
      - name: align
        type: string
        label: Align
      - name: gap
        type: string
        label: Gap
      - name: wrap
        type: string
        label: Wrap
        options:
          - { label: Wrap, value: wrap }
          - { label: No wrap, value: nowrap }
      - name: grow
        type: boolean
        label: Grow

  - label: SimpleGrid
    tagName: SimpleGrid
    category: Layout
    snippet: |
      <SimpleGrid cols={3} spacing="md">

        </SimpleGrid>
    props:
      - name: children
        type: expression
        label: Content
      - name: cols
        type: number
        label: Columns
      - name: spacing
        type: string
        label: Spacing
      - name: verticalSpacing
        type: string
        label: Vertical spacing

  - label: Space
    tagName: Space
    category: Layout
    snippet: <Space h="md" />
    props:
      - name: w
        type: string
        label: Width
      - name: h
        type: string
        label: Height

  - label: Stack
    tagName: Stack
    category: Layout
    snippet: |
      <Stack gap="md">

        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: string
        label: Gap
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
      - name: align
        type: string
        label: Align
      - name: justify
        type: string
        label: Justify

  - label: ScrollArea
    tagName: ScrollArea
    category: Layout
    snippet: |
      <ScrollArea h={200}>

        </ScrollArea>
    props:
      - name: children
        type: expression
        label: Content
      - name: h
        type: string
        label: Height
      - name: type
        type: string
        label: Type
        options:
          - { label: Hover, value: hover }
          - { label: Scroll, value: scroll }
          - { label: Always, value: always }
          - { label: Auto, value: auto }

  - label: Box
    tagName: Box
    category: Layout
    description: Base polymorphic element supporting Mantine's style props.
    snippet: |
      <Box p="md">

        </Box>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Typography ============================
  - label: Blockquote
    tagName: Blockquote
    category: Text
    snippet: <Blockquote cite="– Forrest Gump">Life is like a box of chocolates.</Blockquote>
    props:
      - name: children
        type: expression
        label: Content
      - name: cite
        type: string
        label: Cite
      - name: color
        type: color
        label: Color

  - label: Code
    tagName: Code
    category: Text
    snippet: <Code>npm install</Code>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: color
        label: Color
      - name: block
        type: boolean
        label: Block

  - label: Highlight
    tagName: Highlight
    category: Text
    snippet: <Highlight highlight="this">Highlight this word</Highlight>
    props:
      - name: children
        type: expression
        label: Content
      - name: highlight
        type: string
        label: Highlight
      - name: color
        type: color
        label: Color

  - label: List
    tagName: List
    category: Text
    snippet: |
      <List spacing="xs">
          <List.Item>First</List.Item>
          <List.Item>Second</List.Item>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: type
        type: string
        label: Type
        options:
          - { label: Unordered, value: unordered }
          - { label: Ordered, value: ordered }
      - name: spacing
        type: string
        label: Spacing
      - name: withPadding
        type: boolean
        label: With padding

  - label: List.Item
    tagName: List.Item
    category: Text
    snippet: <List.Item>List item</List.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: icon
        type: expression
        label: Icon

  - label: Mark
    tagName: Mark
    category: Text
    snippet: <Mark color="yellow">highlighted</Mark>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: color
        label: Color

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
      - name: c
        type: color
        label: Color
      - name: fw
        type: string
        label: Font weight
      - name: ta
        type: string
        label: Text align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: truncate
        type: boolean
        label: Truncate

  - label: Title
    tagName: Title
    category: Text
    snippet: <Title order={2}>Title text</Title>
    props:
      - name: children
        type: expression
        label: Text
      - name: order
        type: number
        label: Order
        options:
          - { label: "1", value: 1 }
          - { label: "2", value: 2 }
          - { label: "3", value: 3 }
          - { label: "4", value: 4 }
          - { label: "5", value: 5 }
          - { label: "6", value: 6 }
      - name: size
        type: string
        label: Size
      - name: c
        type: color
        label: Color
      - name: ta
        type: string
        label: Text align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }

  - label: TypographyStylesProvider
    tagName: TypographyStylesProvider
    category: Text
    description: Applies Mantine's prose styles to raw HTML content.
    snippet: |
      <TypographyStylesProvider>
          <div dangerouslySetInnerHTML={{ __html: '<h2>Title</h2><p>Paragraph</p>' }} />
        </TypographyStylesProvider>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Buttons ============================
  - label: ActionIcon
    tagName: ActionIcon
    category: Buttons
    snippet: <ActionIcon variant="filled" aria-label="Settings">+</ActionIcon>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
          - { label: Default, value: default }
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button
    tagName: Button
    category: Buttons
    docsUrl: "https://mantine.dev/core/button/"
    snippet: <Button color="blue">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: color
        label: Color
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
          - { label: White, value: white }
          - { label: Default, value: default }
          - { label: Gradient, value: gradient }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
      - name: radius
        type: string
        label: Radius
      - name: leftSection
        type: expression
        label: Left section
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: fullWidth
        type: boolean
        label: Full width

  - label: Button.Group
    tagName: Button.Group
    category: Buttons
    snippet: |
      <Button.Group>
          <Button variant="default">One</Button>
          <Button variant="default">Two</Button>
        </Button.Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: CloseButton
    tagName: CloseButton
    category: Buttons
    snippet: <CloseButton aria-label="Close" />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
      - name: size
        type: string
        label: Size
      - name: color
        type: color
        label: Color

  - label: CopyButton
    tagName: CopyButton
    category: Buttons
    description: Render-prop button that copies a value to the clipboard.
    snippet: |
      <CopyButton value="https://mantine.dev">
          {({ copied, copy }) => (
            <Button color={copied ? 'teal' : 'blue'} onClick={copy}>
              {copied ? 'Copied' : 'Copy'}
            </Button>
          )}
        </CopyButton>
    props:
      - name: value
        type: string
        label: Value
      - name: timeout
        type: number
        label: Timeout

  - label: FileButton
    tagName: FileButton
    category: Buttons
    snippet: |
      <FileButton accept="image/png,image/jpeg">
          {(props) => <Button {...props}>Upload image</Button>}
        </FileButton>
    props:
      - name: accept
        type: string
        label: Accept
      - name: multiple
        type: boolean
        label: Multiple

  - label: UnstyledButton
    tagName: UnstyledButton
    category: Buttons
    snippet: <UnstyledButton>Unstyled</UnstyledButton>
    props:
      - name: children
        type: expression
        label: Label

  # ============================ Inputs ============================
  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: <Autocomplete label="Pick a value" placeholder="Pick value" data={['React', 'Angular', 'Vue']} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: data
        type: expression
        label: Options
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox label="Accept terms" defaultChecked />
    props:
      - name: label
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox.Group
    tagName: Checkbox.Group
    category: Forms
    snippet: |
      <Checkbox.Group label="Pick frameworks" defaultValue={['react']}>
          <Checkbox value="react" label="React" />
          <Checkbox value="vue" label="Vue" />
        </Checkbox.Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description

  - label: Chip
    tagName: Chip
    category: Forms
    snippet: <Chip defaultChecked>Awesome</Chip>
    props:
      - name: children
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Filled, value: filled }
          - { label: Light, value: light }
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius

  - label: ColorInput
    tagName: ColorInput
    category: Forms
    snippet: <ColorInput label="Color" placeholder="Pick color" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: format
        type: string
        label: Format
        options:
          - { label: hex, value: hex }
          - { label: rgba, value: rgba }
          - { label: hsla, value: hsla }
      - name: size
        type: string
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: ColorPicker
    tagName: ColorPicker
    category: Forms
    snippet: <ColorPicker format="hex" defaultValue="#1971c2" />
    props:
      - name: format
        type: string
        label: Format
        options:
          - { label: hex, value: hex }
          - { label: rgba, value: rgba }
          - { label: hsla, value: hsla }
      - name: size
        type: string
        label: Size
      - name: withPicker
        type: boolean
        label: With picker

  - label: Fieldset
    tagName: Fieldset
    category: Forms
    snippet: |
      <Fieldset legend="Personal information">
          <TextInput label="Name" />
        </Fieldset>
    props:
      - name: children
        type: expression
        label: Content
      - name: legend
        type: string
        label: Legend
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Filled, value: filled }
          - { label: Unstyled, value: unstyled }

  - label: FileInput
    tagName: FileInput
    category: Forms
    snippet: <FileInput label="Upload" placeholder="Choose file" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: accept
        type: string
        label: Accept
      - name: multiple
        type: boolean
        label: Multiple
      - name: clearable
        type: boolean
        label: Clearable

  - label: Input
    tagName: Input
    category: Forms
    description: Base unstyled input — most form fields wrap this.
    snippet: <Input placeholder="Your input" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Filled, value: filled }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: disabled
        type: boolean
        label: Disabled
      - name: error
        type: boolean
        label: Error

  - label: Input.Wrapper
    tagName: Input.Wrapper
    category: Forms
    snippet: |
      <Input.Wrapper label="Email" description="Enter your email" required>
          <Input placeholder="you@example.com" />
        </Input.Wrapper>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: error
        type: string
        label: Error
      - name: required
        type: boolean
        label: Required

  - label: InputBase
    tagName: InputBase
    category: Forms
    description: Input base with wrapper — build custom inputs with label/error.
    snippet: <InputBase label="Custom" placeholder="Your input" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size

  - label: JsonInput
    tagName: JsonInput
    category: Forms
    snippet: <JsonInput label="JSON" placeholder="Textarea will autosize to fit the content" autosize minRows={4} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: autosize
        type: boolean
        label: Autosize
      - name: minRows
        type: number
        label: Min rows

  - label: NativeSelect
    tagName: NativeSelect
    category: Forms
    snippet: <NativeSelect label="Choose" data={['React', 'Vue', 'Angular']} />
    props:
      - name: label
        type: string
        label: Label
      - name: data
        type: expression
        label: Options
      - name: size
        type: string
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: NumberInput
    tagName: NumberInput
    category: Forms
    snippet: <NumberInput label="Amount" placeholder="0" min={0} max={100} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: size
        type: string
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: PasswordInput
    tagName: PasswordInput
    category: Forms
    snippet: <PasswordInput label="Password" placeholder="Your password" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: disabled
        type: boolean
        label: Disabled

  - label: PinInput
    tagName: PinInput
    category: Forms
    snippet: <PinInput length={4} />
    props:
      - name: length
        type: number
        label: Length
      - name: type
        type: string
        label: Type
        options:
          - { label: Number, value: number }
          - { label: Alphanumeric, value: alphanumeric }
      - name: size
        type: string
        label: Size
      - name: mask
        type: boolean
        label: Mask

  - label: Pill
    tagName: Pill
    category: Forms
    snippet: <Pill>React</Pill>
    props:
      - name: children
        type: expression
        label: Label
      - name: size
        type: string
        label: Size
      - name: withRemoveButton
        type: boolean
        label: With remove button

  - label: PillsInput
    tagName: PillsInput
    category: Forms
    snippet: |
      <PillsInput label="Frameworks">
          <Pill.Group>
            <Pill>React</Pill>
            <Pill>Vue</Pill>
            <PillsInput.Field placeholder="Add tag" />
          </Pill.Group>
        </PillsInput>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: size
        type: string
        label: Size

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio label="Option" value="opt" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio.Group
    tagName: Radio.Group
    category: Forms
    snippet: |
      <Radio.Group label="Select your option" defaultValue="react">
          <Radio value="react" label="React" />
          <Radio value="vue" label="Vue" />
        </Radio.Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description

  - label: Rating
    tagName: Rating
    category: Forms
    snippet: <Rating defaultValue={2} />
    props:
      - name: value
        type: number
        label: Value
      - name: count
        type: number
        label: Count
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: readOnly
        type: boolean
        label: Read only

  - label: AngleSlider
    tagName: AngleSlider
    category: Forms
    snippet: <AngleSlider size={60} defaultValue={45} />
    props:
      - name: value
        type: number
        label: Value
      - name: size
        type: number
        label: Size

  - label: SegmentedControl
    tagName: SegmentedControl
    category: Forms
    snippet: <SegmentedControl data={['React', 'Svelte', 'Vue']} />
    props:
      - name: data
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: fullWidth
        type: boolean
        label: Full width
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select
          label="Choose"
          placeholder="Pick one"
          data={['One', 'Two', 'Three']}
        />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: data
        type: expression
        label: Options
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: searchable
        type: boolean
        label: Searchable
      - name: clearable
        type: boolean
        label: Clearable
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={40} />
    props:
      - name: value
        type: number
        label: Value
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: marks
        type: expression
        label: Marks
      - name: disabled
        type: boolean
        label: Disabled

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    snippet: <RangeSlider defaultValue={[20, 60]} />
    props:
      - name: value
        type: expression
        label: Value
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch label="I agree" defaultChecked />
    props:
      - name: label
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: onLabel
        type: string
        label: On label
      - name: offLabel
        type: string
        label: Off label
      - name: disabled
        type: boolean
        label: Disabled

  - label: TextInput
    tagName: TextInput
    category: Forms
    snippet: <TextInput label="Email" placeholder="you@example.com" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: error
        type: string
        label: Error
      - name: disabled
        type: boolean
        label: Disabled
      - name: leftSection
        type: expression
        label: Left section

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea label="Description" placeholder="Enter text..." autosize minRows={2} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: autosize
        type: boolean
        label: Autosize
      - name: minRows
        type: number
        label: Min rows
      - name: maxRows
        type: number
        label: Max rows
      - name: size
        type: string
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: MultiSelect
    tagName: MultiSelect
    category: Forms
    snippet: <MultiSelect label="Pick values" placeholder="Pick values" data={['React', 'Vue', 'Angular', 'Svelte']} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: data
        type: expression
        label: Options
      - name: searchable
        type: boolean
        label: Searchable
      - name: clearable
        type: boolean
        label: Clearable
      - name: size
        type: string
        label: Size

  - label: TagsInput
    tagName: TagsInput
    category: Forms
    snippet: <TagsInput label="Press Enter to submit a tag" placeholder="Enter tag" data={[]} />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: data
        type: expression
        label: Suggestions
      - name: size
        type: string
        label: Size

  - label: Combobox
    tagName: Combobox
    category: Forms
    description: Low-level building block for custom select / autocomplete UIs.
    docsUrl: "https://mantine.dev/core/combobox/"
    snippet: |
      <Combobox>
          <Combobox.Target>
            <Input pointer>Pick option</Input>
          </Combobox.Target>
          <Combobox.Dropdown>
            <Combobox.Options>
              <Combobox.Option value="one">One</Combobox.Option>
              <Combobox.Option value="two">Two</Combobox.Option>
            </Combobox.Options>
          </Combobox.Dropdown>
        </Combobox>
    props:
      - name: children
        type: expression
        label: Content
      - name: store
        type: expression
        label: Store

  # ============================ Data display ============================
  - label: Accordion
    tagName: Accordion
    category: Data
    snippet: |
      <Accordion defaultValue="one">
          <Accordion.Item value="one">
            <Accordion.Control>Section one</Accordion.Control>
            <Accordion.Panel>Panel one content</Accordion.Panel>
          </Accordion.Item>
          <Accordion.Item value="two">
            <Accordion.Control>Section two</Accordion.Control>
            <Accordion.Panel>Panel two content</Accordion.Panel>
          </Accordion.Item>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Contained, value: contained }
          - { label: Filled, value: filled }
          - { label: Separated, value: separated }
      - name: radius
        type: string
        label: Radius
      - name: multiple
        type: boolean
        label: Multiple
      - name: chevronPosition
        type: string
        label: Chevron position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Accordion.Item
    tagName: Accordion.Item
    category: Data
    snippet: |
      <Accordion.Item value="item">
          <Accordion.Control>Control</Accordion.Control>
          <Accordion.Panel>Panel</Accordion.Panel>
        </Accordion.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value

  - label: Accordion.Control
    tagName: Accordion.Control
    category: Data
    snippet: <Accordion.Control>Control label</Accordion.Control>
    props:
      - name: children
        type: expression
        label: Content
      - name: icon
        type: expression
        label: Icon

  - label: Accordion.Panel
    tagName: Accordion.Panel
    category: Data
    snippet: <Accordion.Panel>Panel content</Accordion.Panel>
    props:
      - name: children
        type: expression
        label: Content

  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar radius="xl" />
    props:
      - name: src
        type: string
        label: Image
      - name: alt
        type: string
        label: Alt text
      - name: color
        type: color
        label: Color
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Outline, value: outline }
          - { label: Transparent, value: transparent }
          - { label: White, value: white }
          - { label: Default, value: default }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius

  - label: Avatar.Group
    tagName: Avatar.Group
    category: Data
    snippet: |
      <Avatar.Group>
          <Avatar>A</Avatar>
          <Avatar>B</Avatar>
          <Avatar>+2</Avatar>
        </Avatar.Group>
    props:
      - name: children
        type: expression
        label: Content

  - label: BackgroundImage
    tagName: BackgroundImage
    category: Data
    snippet: |
      <BackgroundImage src="https://placehold.co/600x200" radius="sm">
          <Center p="xl">Overlay content</Center>
        </BackgroundImage>
    props:
      - name: children
        type: expression
        label: Content
      - name: src
        type: string
        label: Image
      - name: radius
        type: string
        label: Radius

  - label: Badge
    tagName: Badge
    category: Data
    snippet: <Badge color="green">New</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Outline, value: outline }
          - { label: Dot, value: dot }
          - { label: Transparent, value: transparent }
          - { label: White, value: white }
          - { label: Default, value: default }
          - { label: Gradient, value: gradient }
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: leftSection
        type: expression
        label: Left section
      - name: circle
        type: boolean
        label: Circle

  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card shadow="sm" padding="lg" radius="md" withBorder>
          <Title order={4}>Card title</Title>
          <Text size="sm" c="dimmed">Card description</Text>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: shadow
        type: string
        label: Shadow
      - name: padding
        type: string
        label: Padding
      - name: radius
        type: string
        label: Radius
      - name: withBorder
        type: boolean
        label: Border

  - label: Card.Section
    tagName: Card.Section
    category: Containers
    snippet: <Card.Section withBorder inheritPadding py="xs">Section</Card.Section>
    props:
      - name: children
        type: expression
        label: Content
      - name: withBorder
        type: boolean
        label: With border
      - name: inheritPadding
        type: boolean
        label: Inherit padding

  - label: ColorSwatch
    tagName: ColorSwatch
    category: Data
    snippet: <ColorSwatch color="#009790" />
    props:
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://placehold.co/400x200" alt="Placeholder" radius="md" />
    props:
      - name: src
        type: string
        label: Image
      - name: alt
        type: string
        label: Alt text
      - name: h
        type: string
        label: Height
      - name: w
        type: string
        label: Width
      - name: radius
        type: string
        label: Radius
      - name: fit
        type: string
        label: Fit
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
          - { label: Fill, value: fill }

  - label: Indicator
    tagName: Indicator
    category: Data
    snippet: |
      <Indicator label="5" size={16}>
          <Avatar />
        </Indicator>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: color
        type: color
        label: Color
      - name: size
        type: number
        label: Size
      - name: position
        type: string
        label: Position
        options:
          - { label: Top start, value: top-start }
          - { label: Top end, value: top-end }
          - { label: Bottom start, value: bottom-start }
          - { label: Bottom end, value: bottom-end }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Kbd
    tagName: Kbd
    category: Data
    snippet: <Kbd>Ctrl + K</Kbd>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size

  - label: NumberFormatter
    tagName: NumberFormatter
    category: Data
    snippet: <NumberFormatter prefix="$ " value={1234567.89} thousandSeparator />
    props:
      - name: value
        type: number
        label: Value
      - name: prefix
        type: string
        label: Prefix
      - name: suffix
        type: string
        label: Suffix
      - name: thousandSeparator
        type: boolean
        label: Thousand separator

  - label: Paper
    tagName: Paper
    category: Containers
    snippet: |
      <Paper p="md" shadow="xs" radius="md" withBorder>

        </Paper>
    props:
      - name: children
        type: expression
        label: Content
      - name: shadow
        type: string
        label: Shadow
      - name: p
        type: string
        label: Padding
      - name: radius
        type: string
        label: Radius
      - name: withBorder
        type: boolean
        label: Border

  - label: Spoiler
    tagName: Spoiler
    category: Data
    snippet: |
      <Spoiler maxHeight={48} showLabel="Show more" hideLabel="Hide">
          <Text>Long content that gets truncated until expanded.</Text>
        </Spoiler>
    props:
      - name: children
        type: expression
        label: Content
      - name: maxHeight
        type: number
        label: Max height
      - name: showLabel
        type: string
        label: Show label
      - name: hideLabel
        type: string
        label: Hide label

  - label: Table
    tagName: Table
    category: Tables
    snippet: |
      <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th>Name</Table.Th>
              <Table.Th>Email</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            <Table.Tr>
              <Table.Td>Alice</Table.Td>
              <Table.Td>alice@example.com</Table.Td>
            </Table.Tr>
          </Table.Tbody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: striped
        type: boolean
        label: Striped
      - name: highlightOnHover
        type: boolean
        label: Highlight on hover
      - name: withTableBorder
        type: boolean
        label: Table border
      - name: withColumnBorders
        type: boolean
        label: Column borders
      - name: verticalSpacing
        type: string
        label: Vertical spacing

  - label: ThemeIcon
    tagName: ThemeIcon
    category: Data
    snippet: <ThemeIcon variant="filled" size="lg">+</ThemeIcon>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Outline, value: outline }
          - { label: Gradient, value: gradient }
          - { label: Default, value: default }
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius

  - label: Timeline
    tagName: Timeline
    category: Data
    snippet: |
      <Timeline active={1} bulletSize={20}>
          <Timeline.Item title="First">
            <Text size="sm">First step</Text>
          </Timeline.Item>
          <Timeline.Item title="Second">
            <Text size="sm">Second step</Text>
          </Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: number
        label: Active
      - name: color
        type: color
        label: Color
      - name: bulletSize
        type: number
        label: Bullet size
      - name: lineWidth
        type: number
        label: Line width

  - label: Timeline.Item
    tagName: Timeline.Item
    category: Data
    snippet: <Timeline.Item title="Step">Content</Timeline.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: bullet
        type: expression
        label: Bullet

  - label: Tree
    tagName: Tree
    category: Data
    description: Hierarchical tree view driven by a nested data array.
    snippet: |
      <Tree
          data={[
            { value: 'src', label: 'src', children: [{ value: 'index.ts', label: 'index.ts' }] },
          ]}
        />
    props:
      - name: data
        type: expression
        label: Data

  # ============================ Navigation ============================
  - label: Anchor
    tagName: Anchor
    category: Navigation
    snippet: <Anchor href="#">Link</Anchor>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: c
        type: color
        label: Color
      - name: underline
        type: string
        label: Underline
        options:
          - { label: Always, value: always }
          - { label: Hover, value: hover }
          - { label: Never, value: never }
      - name: size
        type: string
        label: Size

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <Anchor href="#">Home</Anchor>
          <Anchor href="#">Library</Anchor>
          <Anchor href="#">Data</Anchor>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: separator
        type: string
        label: Separator

  - label: Burger
    tagName: Burger
    category: Navigation
    snippet: <Burger opened={false} aria-label="Toggle navigation" />
    props:
      - name: opened
        type: boolean
        label: Opened
      - name: size
        type: string
        label: Size
      - name: color
        type: color
        label: Color

  - label: NavLink
    tagName: NavLink
    category: Navigation
    snippet: <NavLink label="Dashboard" active />
    props:
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: leftSection
        type: expression
        label: Left section
      - name: active
        type: boolean
        label: Active
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Light, value: light }
          - { label: Subtle, value: subtle }
      - name: color
        type: color
        label: Color
      - name: disabled
        type: boolean
        label: Disabled

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination total={10} />
    props:
      - name: total
        type: number
        label: Total
      - name: value
        type: number
        label: Value
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: withEdges
        type: boolean
        label: With edges

  - label: Stepper
    tagName: Stepper
    category: Navigation
    snippet: |
      <Stepper active={1}>
          <Stepper.Step label="First step" description="Create an account" />
          <Stepper.Step label="Second step" description="Verify email" />
          <Stepper.Step label="Final step" description="Get full access" />
        </Stepper>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: number
        label: Active
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: iconPosition
        type: string
        label: Icon position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Stepper.Step
    tagName: Stepper.Step
    category: Navigation
    snippet: <Stepper.Step label="Step" description="Description" />
    props:
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: icon
        type: expression
        label: Icon

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs defaultValue="gallery">
          <Tabs.List>
            <Tabs.Tab value="gallery">Gallery</Tabs.Tab>
            <Tabs.Tab value="messages">Messages</Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="gallery">Gallery panel</Tabs.Panel>
          <Tabs.Panel value="messages">Messages panel</Tabs.Panel>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Outline, value: outline }
          - { label: Pills, value: pills }
      - name: color
        type: color
        label: Color
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: radius
        type: string
        label: Radius

  - label: Tabs.List
    tagName: Tabs.List
    category: Navigation
    snippet: |
      <Tabs.List>
          <Tabs.Tab value="one">One</Tabs.Tab>
          <Tabs.Tab value="two">Two</Tabs.Tab>
        </Tabs.List>
    props:
      - name: children
        type: expression
        label: Content
      - name: grow
        type: boolean
        label: Grow
      - name: justify
        type: string
        label: Justify

  - label: Tabs.Tab
    tagName: Tabs.Tab
    category: Navigation
    snippet: <Tabs.Tab value="tab">Tab</Tabs.Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: leftSection
        type: expression
        label: Left section
      - name: disabled
        type: boolean
        label: Disabled

  - label: Tabs.Panel
    tagName: Tabs.Panel
    category: Navigation
    snippet: <Tabs.Panel value="tab">Panel content</Tabs.Panel>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value

  # ============================ Feedback ============================
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert title="Heads up!" color="blue">Something happened.</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Light, value: light }
          - { label: Filled, value: filled }
          - { label: Outline, value: outline }
          - { label: Transparent, value: transparent }
          - { label: White, value: white }
          - { label: Default, value: default }
      - name: color
        type: color
        label: Color
      - name: radius
        type: string
        label: Radius
      - name: icon
        type: expression
        label: Icon
      - name: withCloseButton
        type: boolean
        label: Close button

  - label: Loader
    tagName: Loader
    category: Feedback
    snippet: <Loader />
    props:
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: type
        type: string
        label: Type
        options:
          - { label: Oval, value: oval }
          - { label: Bars, value: bars }
          - { label: Dots, value: dots }

  - label: Notification
    tagName: Notification
    category: Feedback
    snippet: <Notification title="Notification" withBorder>This is a notification message.</Notification>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: color
        type: color
        label: Color
      - name: icon
        type: expression
        label: Icon
      - name: withBorder
        type: boolean
        label: With border
      - name: loading
        type: boolean
        label: Loading
      - name: withCloseButton
        type: boolean
        label: Close button

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress value={65} />
    props:
      - name: value
        type: number
        label: Value
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: striped
        type: boolean
        label: Striped
      - name: animated
        type: boolean
        label: Animated

  - label: Progress.Root
    tagName: Progress.Root
    category: Feedback
    description: Compound progress with multiple labelled sections.
    snippet: |
      <Progress.Root size="xl">
          <Progress.Section value={35} color="cyan">
            <Progress.Label>Documents</Progress.Label>
          </Progress.Section>
          <Progress.Section value={28} color="pink">
            <Progress.Label>Photos</Progress.Label>
          </Progress.Section>
        </Progress.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size

  - label: RingProgress
    tagName: RingProgress
    category: Feedback
    snippet: |
      <RingProgress sections={[{ value: 40, color: 'cyan' }]} size={120} thickness={12} />
    props:
      - name: sections
        type: expression
        label: Sections
      - name: size
        type: number
        label: Size
      - name: thickness
        type: number
        label: Thickness
      - name: roundCaps
        type: boolean
        label: Round caps

  - label: SemiCircleProgress
    tagName: SemiCircleProgress
    category: Feedback
    snippet: <SemiCircleProgress value={60} size={200} />
    props:
      - name: value
        type: number
        label: Value
      - name: size
        type: number
        label: Size

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton height={50} circle />
    props:
      - name: height
        type: string
        label: Height
      - name: width
        type: string
        label: Width
      - name: radius
        type: string
        label: Radius
      - name: circle
        type: boolean
        label: Circle
      - name: visible
        type: boolean
        label: Visible
      - name: animate
        type: boolean
        label: Animate

  # ============================ Overlay ============================
  - label: Affix
    tagName: Affix
    category: Overlay
    snippet: |
      <Affix position={{ bottom: 20, right: 20 }}>
          <Button>Scroll to top</Button>
        </Affix>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: expression
        label: Position

  - label: Dialog
    tagName: Dialog
    category: Overlay
    snippet: |
      <Dialog opened={true} withCloseButton onClose={() => {}} size="lg" radius="md">
          <Text size="sm" mb="xs">Subscribe to our newsletter</Text>
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: position
        type: expression
        label: Position
      - name: size
        type: string
        label: Size

  - label: Drawer
    tagName: Drawer
    category: Overlay
    snippet: |
      <Drawer opened={true} onClose={() => {}} title="Drawer">
          Drawer content
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: title
        type: string
        label: Title
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: size
        type: string
        label: Size

  - label: HoverCard
    tagName: HoverCard
    category: Overlay
    snippet: |
      <HoverCard width={280} shadow="md">
          <HoverCard.Target>
            <Button>Hover over me</Button>
          </HoverCard.Target>
          <HoverCard.Dropdown>
            <Text size="sm">Hover card dropdown content</Text>
          </HoverCard.Dropdown>
        </HoverCard>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: string
        label: Width
      - name: position
        type: string
        label: Position
      - name: shadow
        type: string
        label: Shadow

  - label: LoadingOverlay
    tagName: LoadingOverlay
    category: Overlay
    snippet: |
      <Box pos="relative" h={120}>
          <LoadingOverlay visible={true} />
        </Box>
    props:
      - name: visible
        type: boolean
        label: Visible

  - label: Menu
    tagName: Menu
    category: Overlay
    snippet: |
      <Menu shadow="md" width={200}>
          <Menu.Target>
            <Button>Toggle menu</Button>
          </Menu.Target>
          <Menu.Dropdown>
            <Menu.Label>Application</Menu.Label>
            <Menu.Item>Settings</Menu.Item>
            <Menu.Item>Messages</Menu.Item>
            <Menu.Divider />
            <Menu.Item color="red">Delete</Menu.Item>
          </Menu.Dropdown>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content
      - name: shadow
        type: string
        label: Shadow
      - name: width
        type: string
        label: Width
      - name: position
        type: string
        label: Position
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }

  - label: Menu.Item
    tagName: Menu.Item
    category: Overlay
    snippet: <Menu.Item>Menu item</Menu.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: leftSection
        type: expression
        label: Left section
      - name: color
        type: color
        label: Color
      - name: disabled
        type: boolean
        label: Disabled

  - label: Modal
    tagName: Modal
    category: Overlay
    snippet: |
      <Modal opened={true} onClose={() => {}} title="Modal title" centered>
          Modal content
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: title
        type: string
        label: Title
      - name: size
        type: string
        label: Size
      - name: centered
        type: boolean
        label: Centered
      - name: radius
        type: string
        label: Radius

  - label: Overlay
    tagName: Overlay
    category: Overlay
    snippet: |
      <Box pos="relative" h={120}>
          <Overlay color="#000" backgroundOpacity={0.6} />
        </Box>
    props:
      - name: color
        type: color
        label: Color
      - name: backgroundOpacity
        type: number
        label: Background opacity
      - name: blur
        type: number
        label: Blur

  - label: Popover
    tagName: Popover
    category: Overlay
    snippet: |
      <Popover width={200} position="bottom" withArrow shadow="md">
          <Popover.Target>
            <Button>Toggle popover</Button>
          </Popover.Target>
          <Popover.Dropdown>
            <Text size="sm">Popover dropdown content</Text>
          </Popover.Dropdown>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: string
        label: Width
      - name: position
        type: string
        label: Position
      - name: shadow
        type: string
        label: Shadow
      - name: withArrow
        type: boolean
        label: With arrow

  - label: Tooltip
    tagName: Tooltip
    category: Overlay
    snippet: |
      <Tooltip label="Tooltip text">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Target
      - name: label
        type: string
        label: Label
      - name: position
        type: string
        label: Position
      - name: color
        type: color
        label: Color
      - name: withArrow
        type: boolean
        label: With arrow
      - name: multiline
        type: boolean
        label: Multiline

  # ============================ Misc ============================
  - label: Collapse
    tagName: Collapse
    category: Misc
    snippet: |
      <Collapse in={true}>
          <Text>Collapsible content</Text>
        </Collapse>
    props:
      - name: children
        type: expression
        label: Content
      - name: in
        type: boolean
        label: Open

  - label: Divider
    tagName: Divider
    category: Misc
    snippet: <Divider my="md" />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Dashed, value: dashed }
          - { label: Dotted, value: dotted }
      - name: color
        type: color
        label: Color
      - name: label
        type: string
        label: Label
      - name: labelPosition
        type: string
        label: Label position
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size

  - label: FocusTrap
    tagName: FocusTrap
    category: Misc
    description: Traps focus within its child while active.
    snippet: |
      <FocusTrap active={true}>
          <div>
            <TextInput label="Focused input" />
          </div>
        </FocusTrap>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Portal
    tagName: Portal
    category: Misc
    snippet: |
      <Portal>
          <Text>Rendered into document.body</Text>
        </Portal>
    props:
      - name: children
        type: expression
        label: Content

  - label: Transition
    tagName: Transition
    category: Misc
    snippet: |
      <Transition mounted={true} transition="fade" duration={400}>
          {(styles) => <Paper style={styles} p="md" withBorder>Animated content</Paper>}
        </Transition>
    props:
      - name: mounted
        type: boolean
        label: Mounted
      - name: transition
        type: string
        label: Transition
      - name: duration
        type: number
        label: Duration

  - label: VisuallyHidden
    tagName: VisuallyHidden
    category: Misc
    snippet: <VisuallyHidden>Hidden from view, available to screen readers</VisuallyHidden>
    props:
      - name: children
        type: expression
        label: Content
`;
