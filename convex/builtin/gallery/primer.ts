export const PRIMER_YAML = `name: Primer (GitHub)
# GitHub's Primer React — uses styled-components under the hood. We declare
# \`styleCache: styled-components\` so the resolver can redirect the
# StyleSheet target at the iframe head. ThemeProvider + BaseStyles supply
# the default typography/colors.
#
# Roster verified against the package's actual exports at the pinned v36.27.0.
# Banner, Blankslate, DataTable and Table live in @primer/react/experimental
# (not the main entry), loaded here as a secondary module. Icon-typed props
# (leadingVisual / trailingVisual / icon) take an Octicon *component* from
# @primer/octicons-react, exposed under the \`Octicons\` namespace.
source:
  npm: "@primer/react"
  version: "36.27.0"

styleCache:
  kind: styled-components

scope:
  - ThemeProvider
  - BaseStyles
  # Buttons
  - Button
  - IconButton
  - ButtonGroup
  - LinkButton
  # Forms
  - TextInput
  - Textarea
  - Select
  - Checkbox
  - Radio
  - RadioGroup
  - FormControl
  - Autocomplete
  - TextInputWithTokens
  - CheckboxGroup
  - ToggleSwitch
  - SegmentedControl
  # Text & headings
  - Heading
  - Text
  - Link
  - Truncate
  # Containers
  - Box
  - PageLayout
  - Stack
  - Dialog
  - Overlay
  - Details
  - AnchoredOverlay
  # Feedback
  - Flash
  - Label
  - StateLabel
  - LabelGroup
  - CounterLabel
  - Spinner
  - ProgressBar
  - Token
  - IssueLabelToken
  - AvatarToken
  - Tooltip
  # Data
  - Avatar
  - AvatarStack
  - AvatarPair
  - ActionList
  - TreeView
  - Timeline
  - RelativeTime
  # Navigation
  - Breadcrumbs
  - UnderlineNav
  - NavList
  - TabNav
  - Pagination
  - SubNav
  - Header
  - Pagehead
  - ActionMenu
  - SelectPanel

scopeNamespace: Primer

# Banner / Blankslate / DataTable / Table ship from the experimental entry, and
# Octicons ship from a separate package — both loaded as secondary modules.
additionalModules:
  - npm: "@primer/react/experimental"
    version: "36.27.0"
    scope: [Banner, Blankslate, DataTable, Table]
  - npm: "@primer/octicons-react"
    version: "19.28.1"
    scopeNamespace: Octicons

providers:
  - import: ThemeProvider
    props: {}
    siblings:
      - import: BaseStyles
        props: {}

tokens:
  colors:
    Accent: "#0969da"
    Success: "#1a7f37"
    Danger: "#cf222e"
    Attention: "#9a6700"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button>Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Danger, value: danger }
          - { label: Invisible, value: invisible }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: leadingVisual
        type: icon
        iconSource: Octicons
        iconNames: [SearchIcon, PlusIcon, PencilIcon, TrashIcon, CheckIcon, DownloadIcon]
        label: Leading Visual
      - name: trailingVisual
        type: icon
        iconSource: Octicons
        iconNames: [ChevronDownIcon, ArrowRightIcon, LinkExternalIcon]
        label: Trailing Visual
      - name: block
        type: boolean
        label: Block
      - name: disabled
        type: boolean
        label: Disabled

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton icon={Octicons.SearchIcon} aria-label="Search" />
    props:
      - name: icon
        type: icon
        iconSource: Octicons
        iconNames: [SearchIcon, PlusIcon, PencilIcon, TrashIcon, KebabHorizontalIcon, GearIcon]
        label: Icon
      - name: aria-label
        type: string
        label: Aria Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Danger, value: danger }
          - { label: Invisible, value: invisible }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button>Left</Button>
          <Button>Middle</Button>
          <Button>Right</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons

  - label: LinkButton
    tagName: LinkButton
    category: Buttons
    snippet: <LinkButton href="#">Link button</LinkButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Danger, value: danger }
          - { label: Invisible, value: invisible }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  # ============================ Forms ============================
  - label: TextInput
    tagName: TextInput
    category: Forms
    snippet: <TextInput placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: validationStatus
        type: string
        label: Validation Status
        options:
          - { label: Error, value: error }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: block
        type: boolean
        label: Block
      - name: leadingVisual
        type: icon
        iconSource: Octicons
        iconNames: [SearchIcon, PersonIcon, MailIcon]
        label: Leading Visual
      - name: trailingVisual
        type: icon
        iconSource: Octicons
        iconNames: [SearchIcon, XIcon]
        label: Trailing Visual
      - name: monospace
        type: boolean
        label: Monospace
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Enter text" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: rows
        type: number
        label: Rows
      - name: resize
        type: string
        label: Resize
        options:
          - { label: None, value: none }
          - { label: Both, value: both }
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: block
        type: boolean
        label: Block
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select>
          <Select.Option value="a">Option A</Select.Option>
          <Select.Option value="b">Option B</Select.Option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: validationStatus
        type: string
        label: Validation Status
        options:
          - { label: Error, value: error }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: block
        type: boolean
        label: Block
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select.Option
    tagName: Select.Option
    category: Forms
    snippet: <Select.Option value="a">Option A</Select.Option>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Label

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    snippet: |
      <CheckboxGroup>
          <CheckboxGroup.Label>Choose</CheckboxGroup.Label>
          <FormControl>
            <Checkbox value="a" />
            <FormControl.Label>Option A</FormControl.Label>
          </FormControl>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Content

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="a" name="group" />
    props:
      - name: value
        type: string
        label: Value
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup name="group">
          <RadioGroup.Label>Choose</RadioGroup.Label>
          <FormControl>
            <Radio value="a" />
            <FormControl.Label>Option A</FormControl.Label>
          </FormControl>
        </RadioGroup>
    props:
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Content

  - label: FormControl
    tagName: FormControl
    category: Forms
    snippet: |
      <FormControl>
          <FormControl.Label>Email</FormControl.Label>
          <TextInput />
          <FormControl.Caption>We never share it.</FormControl.Caption>
        </FormControl>
    props:
      - name: children
        type: expression
        label: Content
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled

  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: |
      <Autocomplete>
          <Autocomplete.Input />
        </Autocomplete>
    props:
      - name: children
        type: expression
        label: Content

  - label: TextInputWithTokens
    tagName: TextInputWithTokens
    category: Forms
    snippet: |
      <TextInputWithTokens tokens={[{ text: 'one', id: 0 }, { text: 'two', id: 1 }]} placeholder="Add" onTokenRemove={() => {}} />
    props:
      - name: tokens
        type: expression
        label: Tokens
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: ToggleSwitch
    tagName: ToggleSwitch
    category: Forms
    snippet: <ToggleSwitch aria-label="Toggle" />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: disabled
        type: boolean
        label: Disabled
      - name: aria-label
        type: string
        label: Aria Label

  - label: SegmentedControl
    tagName: SegmentedControl
    category: Forms
    snippet: |
      <SegmentedControl aria-label="View">
          <SegmentedControl.Button selected>Preview</SegmentedControl.Button>
          <SegmentedControl.Button>Code</SegmentedControl.Button>
        </SegmentedControl>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: fullWidth
        type: boolean
        label: Full Width

  - label: SegmentedControl.Button
    tagName: SegmentedControl.Button
    category: Forms
    snippet: <SegmentedControl.Button selected>Preview</SegmentedControl.Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: leadingIcon
        type: icon
        iconSource: Octicons
        iconNames: [EyeIcon, CodeIcon, FileIcon]
        label: Leading Icon
      - name: selected
        type: boolean
        label: Selected

  # ============================ Text & headings ============================
  - label: Heading
    tagName: Heading
    category: Text
    snippet: <Heading as="h2">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
        options:
          - { label: h1, value: h1 }
          - { label: h2, value: h2 }
          - { label: h3, value: h3 }
          - { label: h4, value: h4 }
          - { label: h5, value: h5 }
          - { label: h6, value: h6 }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: sx
        type: expression
        label: SX

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Light, value: light }
          - { label: Normal, value: normal }
          - { label: Medium, value: medium }
          - { label: Semibold, value: semibold }
      - name: sx
        type: expression
        label: SX

  - label: Link
    tagName: Link
    category: Text
    snippet: <Link href="#">Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: muted
        type: boolean
        label: Muted
      - name: underline
        type: boolean
        label: Underline
      - name: inline
        type: boolean
        label: Inline

  - label: Truncate
    tagName: Truncate
    category: Text
    snippet: <Truncate title="A very long string that gets truncated" maxWidth={160}>A very long string that gets truncated</Truncate>
    props:
      - name: children
        type: expression
        label: Text
      - name: maxWidth
        type: number
        label: Max Width
      - name: inline
        type: boolean
        label: Inline
      - name: expandable
        type: boolean
        label: Expandable

  # ============================ Containers ============================
  - label: Box
    tagName: Box
    category: Containers
    snippet: |
      <Box p={3} borderRadius={2} sx={{ bg: 'canvas.subtle' }}>
          Box content
        </Box>
    props:
      - name: children
        type: expression
        label: Content
      - name: p
        type: number
        label: Padding
      - name: bg
        type: string
        label: Background
      - name: borderRadius
        type: number
        label: Border Radius
      - name: sx
        type: expression
        label: SX

  - label: PageLayout
    tagName: PageLayout
    category: Containers
    snippet: |
      <PageLayout>
          <PageLayout.Header>Header</PageLayout.Header>
          <PageLayout.Content>Main content</PageLayout.Content>
          <PageLayout.Pane>Sidebar</PageLayout.Pane>
          <PageLayout.Footer>Footer</PageLayout.Footer>
        </PageLayout>
    props:
      - name: children
        type: expression
        label: Content
      - name: containerWidth
        type: string
        label: Container Width
        options:
          - { label: Full, value: full }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }

  - label: Stack
    tagName: Stack
    category: Containers
    snippet: |
      <Stack direction="horizontal" gap="normal">
          <Button>One</Button>
          <Button>Two</Button>
        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: gap
        type: string
        label: Gap
        options:
          - { label: None, value: none }
          - { label: Condensed, value: condensed }
          - { label: Normal, value: normal }
          - { label: Spacious, value: spacious }
      - name: align
        type: string
        label: Align
        options:
          - { label: Stretch, value: stretch }
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: Stack.Item
    tagName: Stack.Item
    category: Containers
    snippet: <Stack.Item grow>Item</Stack.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: grow
        type: boolean
        label: Grow

  - label: Dialog
    tagName: Dialog
    category: Containers
    snippet: |
      <Dialog title="Dialog title" onClose={() => {}}>
          Dialog content goes here.
        </Dialog>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: width
        type: string
        label: Width
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }
      - name: footerButtons
        type: expression
        label: Footer Buttons
      - name: onClose
        type: expression
        label: On Close

  - label: Overlay
    tagName: Overlay
    category: Containers
    snippet: |
      <Overlay onClose={() => {}} returnFocusRef={{ current: null }} width="small">
          <Box p={3}>Overlay content</Box>
        </Overlay>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: string
        label: Width
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }
      - name: height
        type: string
        label: Height
        options:
          - { label: Auto, value: auto }
          - { label: XSmall, value: xsmall }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Details
    tagName: Details
    category: Containers
    snippet: |
      <Details>
          <summary>More details</summary>
          <Box pt={2}>Hidden content</Box>
        </Details>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open

  - label: AnchoredOverlay
    tagName: AnchoredOverlay
    category: Containers
    snippet: |
      <AnchoredOverlay open={false} renderAnchor={(anchorProps) => <Button {...anchorProps}>Open</Button>}>
          <Box p={3}>Overlay content</Box>
        </AnchoredOverlay>
    props:
      - name: renderAnchor
        type: expression
        label: Render Anchor
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open

  # ============================ Feedback ============================
  - label: Flash
    tagName: Flash
    category: Feedback
    snippet: <Flash variant="success">Changes saved.</Flash>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
      - name: full
        type: boolean
        label: Full

  - label: Label
    tagName: Label
    category: Feedback
    snippet: <Label>Label</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Accent, value: accent }
          - { label: Success, value: success }
          - { label: Attention, value: attention }
          - { label: Severe, value: severe }
          - { label: Danger, value: danger }
          - { label: Done, value: done }
          - { label: Sponsors, value: sponsors }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: StateLabel
    tagName: StateLabel
    category: Feedback
    snippet: <StateLabel status="issueOpened">Open</StateLabel>
    props:
      - name: children
        type: expression
        label: Text
      - name: status
        type: string
        label: Status
        options:
          - { label: Issue opened, value: issueOpened }
          - { label: Issue closed, value: issueClosed }
          - { label: Issue draft, value: issueDraft }
          - { label: Pull opened, value: pullOpened }
          - { label: Pull closed, value: pullClosed }
          - { label: Pull merged, value: pullMerged }
          - { label: Draft, value: draft }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Small, value: small }
          - { label: Normal, value: normal }

  - label: LabelGroup
    tagName: LabelGroup
    category: Feedback
    snippet: |
      <LabelGroup>
          <Label>One</Label>
          <Label>Two</Label>
          <Label>Three</Label>
        </LabelGroup>
    props:
      - name: children
        type: expression
        label: Labels
      - name: visibleChildCount
        type: number
        label: Visible Child Count

  - label: CounterLabel
    tagName: CounterLabel
    category: Feedback
    snippet: <CounterLabel>12</CounterLabel>
    props:
      - name: children
        type: expression
        label: Count
      - name: scheme
        type: string
        label: Scheme
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }

  - label: Banner
    tagName: Banner
    category: Feedback
    snippet: <Banner title="Heads up" description="Details go here." variant="info" />
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: expression
        label: Description
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Critical, value: critical }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Upsell, value: upsell }
          - { label: Warning, value: warning }
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: hideTitle
        type: boolean
        label: Hide Title

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: srText
        type: string
        label: Screen Reader Text

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar progress={60} />
    props:
      - name: progress
        type: number
        label: Progress
      - name: barSize
        type: string
        label: Bar Size
        options:
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: inline
        type: boolean
        label: Inline

  - label: Token
    tagName: Token
    category: Feedback
    snippet: <Token text="token" />
    props:
      - name: text
        type: string
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }
      - name: leadingVisual
        type: icon
        iconSource: Octicons
        iconNames: [TagIcon, GitBranchIcon, IssueOpenedIcon]
        label: Leading Visual
      - name: onRemove
        type: expression
        label: On Remove

  - label: IssueLabelToken
    tagName: IssueLabelToken
    category: Feedback
    snippet: <IssueLabelToken text="bug" fillColor="#d73a4a" />
    props:
      - name: text
        type: string
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: AvatarToken
    tagName: AvatarToken
    category: Feedback
    snippet: <AvatarToken text="Dom White" avatarSrc="https://avatars.githubusercontent.com/u/0" />
    props:
      - name: text
        type: string
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip text="More information" direction="n">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: text
        type: string
        label: Text
      - name: direction
        type: string
        label: Direction
        options:
          - { label: North, value: n }
          - { label: South, value: s }
          - { label: East, value: e }
          - { label: West, value: w }
          - { label: North east, value: ne }
          - { label: North west, value: nw }
          - { label: South east, value: se }
          - { label: South west, value: sw }
      - name: children
        type: expression
        label: Trigger

  - label: Blankslate
    tagName: Blankslate
    category: Feedback
    snippet: |
      <Blankslate>
          <Blankslate.Heading>No results found</Blankslate.Heading>
          <Blankslate.Description>Try a different search term.</Blankslate.Description>
        </Blankslate>
    props:
      - name: heading
        type: string
        label: Heading
      - name: children
        type: expression
        label: Content
      - name: narrow
        type: boolean
        label: Narrow
      - name: spacious
        type: boolean
        label: Spacious

  # ============================ Data ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar src="https://avatars.githubusercontent.com/u/0" alt="Avatar" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: size
        type: number
        label: Size
      - name: square
        type: boolean
        label: Square

  - label: AvatarStack
    tagName: AvatarStack
    category: Data
    snippet: |
      <AvatarStack>
          <Avatar src="https://avatars.githubusercontent.com/u/1" />
          <Avatar src="https://avatars.githubusercontent.com/u/2" />
          <Avatar src="https://avatars.githubusercontent.com/u/3" />
        </AvatarStack>
    props:
      - name: children
        type: expression
        label: Avatars
      - name: alignRight
        type: boolean
        label: Align Right
      - name: disableExpand
        type: boolean
        label: Disable Expand

  - label: AvatarPair
    tagName: AvatarPair
    category: Data
    snippet: |
      <AvatarPair>
          <Avatar src="https://avatars.githubusercontent.com/u/1" />
          <Avatar src="https://avatars.githubusercontent.com/u/2" />
        </AvatarPair>
    props:
      - name: children
        type: expression
        label: Avatars

  - label: ActionList
    tagName: ActionList
    category: Data
    snippet: |
      <ActionList>
          <ActionList.Item>New file</ActionList.Item>
          <ActionList.Item>Copy link</ActionList.Item>
          <ActionList.Divider />
          <ActionList.Item variant="danger">Delete file</ActionList.Item>
        </ActionList>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Inset, value: inset }
          - { label: Full, value: full }
      - name: selectionVariant
        type: string
        label: Selection Variant
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: ActionList.Item
    tagName: ActionList.Item
    category: Data
    snippet: <ActionList.Item>Menu item</ActionList.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Danger, value: danger }
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled

  - label: ActionList.Group
    tagName: ActionList.Group
    category: Data
    snippet: |
      <ActionList.Group title="Actions">
          <ActionList.Item>Item</ActionList.Item>
        </ActionList.Group>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Items

  - label: DataTable
    tagName: DataTable
    category: Data
    description: Data-heavy table — minimal static example.
    snippet: |
      <Table.Container>
          <Table.Title id="repos">Repositories</Table.Title>
          <DataTable
            aria-labelledby="repos"
            data={[{ id: 1, name: 'primer/react', stars: 3400 }]}
            columns={[
              { header: 'Name', field: 'name', rowHeader: true },
              { header: 'Stars', field: 'stars' },
            ]}
          />
        </Table.Container>
    props:
      - name: data
        type: expression
        label: Data
      - name: columns
        type: expression
        label: Columns
      - name: aria-labelledby
        type: string
        label: Aria Labelledby

  - label: TreeView
    tagName: TreeView
    category: Data
    snippet: |
      <TreeView aria-label="Files">
          <TreeView.Item id="src" defaultExpanded>
            src
            <TreeView.SubTree>
              <TreeView.Item id="app">App.tsx</TreeView.Item>
            </TreeView.SubTree>
          </TreeView.Item>
        </TreeView>
    props:
      - name: children
        type: expression
        label: Items
      - name: aria-label
        type: string
        label: Aria Label

  - label: TreeView.Item
    tagName: TreeView.Item
    category: Data
    snippet: <TreeView.Item id="item">Tree item</TreeView.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: current
        type: boolean
        label: Current
      - name: expanded
        type: boolean
        label: Expanded

  - label: Timeline
    tagName: Timeline
    category: Data
    snippet: |
      <Timeline>
          <Timeline.Item>
            <Timeline.Badge />
            <Timeline.Body>Opened this issue</Timeline.Body>
          </Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Items
      - name: clipSidebar
        type: boolean
        label: Clip Sidebar

  - label: Timeline.Item
    tagName: Timeline.Item
    category: Data
    snippet: |
      <Timeline.Item>
          <Timeline.Badge />
          <Timeline.Body>Event description</Timeline.Body>
        </Timeline.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: condensed
        type: boolean
        label: Condensed

  - label: RelativeTime
    tagName: RelativeTime
    category: Data
    snippet: <RelativeTime date={new Date()} />
    props:
      - name: date
        type: expression
        label: Date
      - name: tense
        type: string
        label: Tense
        options:
          - { label: Auto, value: auto }
          - { label: Past, value: past }
          - { label: Future, value: future }
      - name: format
        type: string
        label: Format
        options:
          - { label: Auto, value: auto }
          - { label: Micro, value: micro }
          - { label: Elapsed, value: elapsed }

  # ============================ Navigation ============================
  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <Breadcrumbs.Item href="#">Home</Breadcrumbs.Item>
          <Breadcrumbs.Item href="#">Repositories</Breadcrumbs.Item>
          <Breadcrumbs.Item href="#" selected>Current</Breadcrumbs.Item>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items

  - label: Breadcrumbs.Item
    tagName: Breadcrumbs.Item
    category: Navigation
    snippet: <Breadcrumbs.Item href="#">Page</Breadcrumbs.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: selected
        type: boolean
        label: Selected

  - label: UnderlineNav
    tagName: UnderlineNav
    category: Navigation
    snippet: |
      <UnderlineNav aria-label="Repository">
          <UnderlineNav.Item aria-current="page">Code</UnderlineNav.Item>
          <UnderlineNav.Item counter={12}>Issues</UnderlineNav.Item>
          <UnderlineNav.Item counter={3}>Pull requests</UnderlineNav.Item>
        </UnderlineNav>
    props:
      - name: children
        type: expression
        label: Items
      - name: aria-label
        type: string
        label: Aria Label

  - label: UnderlineNav.Item
    tagName: UnderlineNav.Item
    category: Navigation
    snippet: <UnderlineNav.Item>Item</UnderlineNav.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: icon
        iconSource: Octicons
        iconNames: [CodeIcon, IssueOpenedIcon, GitPullRequestIcon, GearIcon]
        label: Icon
      - name: counter
        type: number
        label: Counter

  - label: NavList
    tagName: NavList
    category: Navigation
    snippet: |
      <NavList aria-label="Settings">
          <NavList.Item href="#" aria-current="page">General</NavList.Item>
          <NavList.Item href="#">Access</NavList.Item>
          <NavList.Item href="#">Branches</NavList.Item>
        </NavList>
    props:
      - name: children
        type: expression
        label: Items
      - name: aria-label
        type: string
        label: Aria Label

  - label: NavList.Item
    tagName: NavList.Item
    category: Navigation
    snippet: <NavList.Item href="#">Item</NavList.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href

  - label: TabNav
    tagName: TabNav
    category: Navigation
    snippet: |
      <TabNav aria-label="Main">
          <TabNav.Link href="#" selected>Home</TabNav.Link>
          <TabNav.Link href="#">Documentation</TabNav.Link>
        </TabNav>
    props:
      - name: children
        type: expression
        label: Links
      - name: aria-label
        type: string
        label: Aria Label

  - label: TabNav.Link
    tagName: TabNav.Link
    category: Navigation
    snippet: <TabNav.Link href="#">Tab</TabNav.Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: selected
        type: boolean
        label: Selected

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination pageCount={15} currentPage={2} onPageChange={() => {}} />
    props:
      - name: pageCount
        type: number
        label: Page Count
      - name: currentPage
        type: number
        label: Current Page
      - name: showPages
        type: boolean
        label: Show Pages

  - label: SubNav
    tagName: SubNav
    category: Navigation
    snippet: |
      <SubNav aria-label="Filters">
          <SubNav.Links>
            <SubNav.Link href="#" selected>All</SubNav.Link>
            <SubNav.Link href="#">Open</SubNav.Link>
          </SubNav.Links>
        </SubNav>
    props:
      - name: children
        type: expression
        label: Content
      - name: aria-label
        type: string
        label: Aria Label

  - label: Header
    tagName: Header
    category: Navigation
    snippet: |
      <Header>
          <Header.Item>
            <Header.Link href="#">Statecraft</Header.Link>
          </Header.Item>
          <Header.Item full>Menu</Header.Item>
        </Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Header.Item
    tagName: Header.Item
    category: Navigation
    snippet: <Header.Item>Item</Header.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: full
        type: boolean
        label: Full

  - label: Pagehead
    tagName: Pagehead
    category: Navigation
    snippet: <Pagehead as="h2">Settings</Pagehead>
    props:
      - name: children
        type: expression
        label: Content
      - name: as
        type: string
        label: As

  - label: ActionMenu
    tagName: ActionMenu
    category: Navigation
    snippet: |
      <ActionMenu>
          <ActionMenu.Button>Open menu</ActionMenu.Button>
          <ActionMenu.Overlay>
            <ActionList>
              <ActionList.Item>New file</ActionList.Item>
              <ActionList.Item>Copy link</ActionList.Item>
            </ActionList>
          </ActionMenu.Overlay>
        </ActionMenu>
    props:
      - name: children
        type: expression
        label: Content

  - label: SelectPanel
    tagName: SelectPanel
    category: Navigation
    description: Filterable selection panel — renders relative to a button anchor in real usage.
    snippet: |
      <SelectPanel
          title="Select labels"
          placeholderText="Filter labels"
          items={[{ text: 'bug' }, { text: 'enhancement' }]}
          selected={[]}
          onSelectedChange={() => {}}
          onOpenChange={() => {}}
          renderAnchor={(anchorProps) => <Button {...anchorProps}>Labels</Button>}
        />
    props:
      - name: title
        type: string
        label: Title
      - name: items
        type: expression
        label: Items
      - name: selected
        type: expression
        label: Selected
      - name: placeholderText
        type: string
        label: Placeholder Text
`;
