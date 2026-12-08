export const GEIST_UI_YAML = `name: Geist UI
# Geist UI — minimal, clean components inspired by Vercel's design language.
# Self-hosted CSS comes from the library itself once GeistProvider mounts;
# CssBaseline adds normalized base styles.
# Roster verified against the geist-org/react@v2.3.8 source tree
# (components/ directory + per-component index files).
source:
  npm: "@geist-ui/core"
  version: "2.3.8"

scope:
  - GeistProvider
  - CssBaseline
  - Button
  - ButtonGroup
  - ButtonDropdown
  - Input
  - Textarea
  - Select
  - AutoComplete
  - Checkbox
  - Radio
  - Toggle
  - Slider
  - Rating
  - Fieldset
  - Card
  - Collapse
  - Tabs
  - Grid
  - Page
  - Divider
  - Spacer
  - Drawer
  - Modal
  - Tag
  - Badge
  - Note
  - Dot
  - Progress
  - Capacity
  - Loading
  - Spinner
  - Tooltip
  - Popover
  - Avatar
  - User
  - Table
  - Description
  - Tree
  - Pagination
  - Breadcrumbs
  - Image
  - Text
  - Display
  - Link
  - Code
  - Keyboard
  - Snippet

scopeNamespace: Geist

providers:
  - import: GeistProvider
    props: {}
    siblings:
      - import: CssBaseline

tokens:
  colors:
    Foreground: "#000"
    Background: "#fff"
    Success: "#0070f3"
    Warning: "#f5a623"
    Error: "#ee0000"

components:
  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: A clickable button with type, ghost and shadow variants.
    docsUrl: https://geist-ui.dev/en-us/components/button
    snippet: <Button type="secondary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: Abort, value: abort }
      - name: ghost
        type: boolean
        label: Ghost
      - name: shadow
        type: boolean
        label: Shadow
      - name: auto
        type: boolean
        label: Auto width
      - name: loading
        type: boolean
        label: Loading
      - name: scale
        type: number
        label: Scale
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button Group
    tagName: ButtonGroup
    category: Buttons
    description: Groups related buttons into a single connected control.
    docsUrl: https://geist-ui.dev/en-us/components/button-group
    snippet: |
      <ButtonGroup>
          <Button>One</Button>
          <Button>Two</Button>
          <Button>Three</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: vertical
        type: boolean
        label: Vertical
      - name: ghost
        type: boolean
        label: Ghost
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button Dropdown
    tagName: ButtonDropdown
    category: Buttons
    description: A primary button paired with a dropdown of secondary actions.
    docsUrl: https://geist-ui.dev/en-us/components/button-dropdown
    snippet: |
      <ButtonDropdown>
          <ButtonDropdown.Item main>Default</ButtonDropdown.Item>
          <ButtonDropdown.Item>Secondary</ButtonDropdown.Item>
          <ButtonDropdown.Item>Tertiary</ButtonDropdown.Item>
        </ButtonDropdown>
    props:
      - name: children
        type: expression
        label: Items
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: auto
        type: boolean
        label: Auto width
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  # --- Forms ---
  - label: Input
    tagName: Input
    category: Forms
    description: A single-line text input with label and status variants.
    docsUrl: https://geist-ui.dev/en-us/components/input
    snippet: <Input placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: label
        type: string
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: width
        type: string
        label: Width
      - name: clearable
        type: boolean
        label: Clearable
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Forms
    description: A multi-line text input.
    docsUrl: https://geist-ui.dev/en-us/components/textarea
    snippet: <Textarea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: width
        type: string
        label: Width
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    description: A dropdown for choosing one or more options.
    docsUrl: https://geist-ui.dev/en-us/components/select
    snippet: |
      <Select placeholder="Choose one">
          <Select.Option value="1">Option 1</Select.Option>
          <Select.Option value="2">Option 2</Select.Option>
          <Select.Option value="3">Option 3</Select.Option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: multiple
        type: boolean
        label: Multiple
      - name: clearable
        type: boolean
        label: Clearable
      - name: disabled
        type: boolean
        label: Disabled

  - label: AutoComplete
    tagName: AutoComplete
    category: Forms
    description: A text input with a suggestion dropdown.
    docsUrl: https://geist-ui.dev/en-us/components/auto-complete
    snippet: |
      <AutoComplete placeholder="Enter here" options={[{ label: 'London', value: 'london' }, { label: 'Sydney', value: 'sydney' }]} />
    props:
      - name: options
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: clearable
        type: boolean
        label: Clearable
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A control that toggles a boolean value.
    docsUrl: https://geist-ui.dev/en-us/components/checkbox
    snippet: <Checkbox>Option</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio.Group
    category: Forms
    description: A set of mutually exclusive radio options.
    docsUrl: https://geist-ui.dev/en-us/components/radio
    snippet: |
      <Radio.Group value="1">
          <Radio value="1">Option 1</Radio>
          <Radio value="2">Option 2</Radio>
          <Radio value="3">Option 3</Radio>
        </Radio.Group>
    props:
      - name: children
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: useRow
        type: boolean
        label: Horizontal
      - name: disabled
        type: boolean
        label: Disabled

  - label: Toggle
    tagName: Toggle
    category: Forms
    description: A switch for turning a setting on or off.
    docsUrl: https://geist-ui.dev/en-us/components/toggle
    snippet: <Toggle />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    description: Lets the user pick a numeric value within a range.
    docsUrl: https://geist-ui.dev/en-us/components/slider
    snippet: <Slider initialValue={40} />
    props:
      - name: initialValue
        type: number
        label: Initial
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: showMarkers
        type: boolean
        label: Show markers
      - name: disabled
        type: boolean
        label: Disabled

  - label: Rating
    tagName: Rating
    category: Forms
    description: A star-style rating control.
    docsUrl: https://geist-ui.dev/en-us/components/rating
    snippet: <Rating initialValue={3} count={5} />
    props:
      - name: initialValue
        type: number
        label: Initial value
      - name: count
        type: number
        label: Count
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: locked
        type: boolean
        label: Locked

  - label: Fieldset
    tagName: Fieldset
    category: Forms
    description: Groups related content with a title, body and footer.
    docsUrl: https://geist-ui.dev/en-us/components/fieldset
    snippet: |
      <Fieldset>
          <Fieldset.Title>Title</Fieldset.Title>
          <Fieldset.Subtitle>Subtitle text describing this section.</Fieldset.Subtitle>
          <Fieldset.Footer>
            Footer note
            <Button auto scale={0.5}>Action</Button>
          </Fieldset.Footer>
        </Fieldset>
    props:
      - name: children
        type: expression
        label: Content

  # --- Containers ---
  - label: Card
    tagName: Card
    category: Containers
    description: A bordered surface for grouping content.
    docsUrl: https://geist-ui.dev/en-us/components/card
    snippet: |
      <Card>
          <Text h4>Card title</Text>
          <Text>Card body content.</Text>
          <Card.Footer>Footer</Card.Footer>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: shadow
        type: boolean
        label: Shadow
      - name: hoverable
        type: boolean
        label: Hoverable

  - label: Collapse
    tagName: Collapse.Group
    category: Containers
    description: Vertically stacked, expandable sections.
    docsUrl: https://geist-ui.dev/en-us/components/collapse
    snippet: |
      <Collapse.Group>
          <Collapse title="Section one">
            <Text>Content for the first section.</Text>
          </Collapse>
          <Collapse title="Section two">
            <Text>Content for the second section.</Text>
          </Collapse>
        </Collapse.Group>
    props:
      - name: children
        type: expression
        label: Sections
      - name: accordion
        type: boolean
        label: Accordion

  - label: Tabs
    tagName: Tabs
    category: Containers
    description: Layered sections of content shown one panel at a time.
    docsUrl: https://geist-ui.dev/en-us/components/tabs
    snippet: |
      <Tabs initialValue="1">
          <Tabs.Item label="Account" value="1">Account settings</Tabs.Item>
          <Tabs.Item label="Password" value="2">Password settings</Tabs.Item>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Items
      - name: initialValue
        type: string
        label: Initial value
      - name: hideDivider
        type: boolean
        label: Hide divider
      - name: hideBorder
        type: boolean
        label: Hide border

  - label: Grid
    tagName: Grid.Container
    category: Containers
    description: A responsive 24-column grid layout.
    docsUrl: https://geist-ui.dev/en-us/components/grid
    snippet: |
      <Grid.Container gap={2}>
          <Grid xs={12}><Card>Left</Card></Grid>
          <Grid xs={12}><Card>Right</Card></Grid>
        </Grid.Container>
    props:
      - name: children
        type: expression
        label: Columns
      - name: gap
        type: number
        label: Gap
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Flex start, value: flex-start }
          - { label: Center, value: center }
          - { label: Flex end, value: flex-end }
          - { label: Space between, value: space-between }
          - { label: Space around, value: space-around }
      - name: alignItems
        type: string
        label: Align items
        options:
          - { label: Flex start, value: flex-start }
          - { label: Center, value: center }
          - { label: Flex end, value: flex-end }
          - { label: Stretch, value: stretch }

  - label: Page
    tagName: Page
    category: Containers
    description: A page-level layout shell with header, content and footer.
    docsUrl: https://geist-ui.dev/en-us/components/page
    snippet: |
      <Page>
          <Page.Header>Header</Page.Header>
          <Page.Content>
            <Text h2>Page content</Text>
          </Page.Content>
          <Page.Footer>Footer</Page.Footer>
        </Page>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: string
        label: Width
      - name: dotBackdrop
        type: boolean
        label: Dot backdrop
      - name: dotSize
        type: string
        label: Dot size

  - label: Divider
    tagName: Divider
    category: Containers
    description: A horizontal or vertical separator with optional text.
    docsUrl: https://geist-ui.dev/en-us/components/divider
    snippet: <Divider>Section</Divider>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: vertical
        type: boolean
        label: Vertical

  - label: Spacer
    tagName: Spacer
    category: Containers
    description: An empty box that adds spacing between elements.
    docsUrl: https://geist-ui.dev/en-us/components/spacer
    snippet: <Spacer h={2} />
    props:
      - name: h
        type: number
        label: Height
      - name: w
        type: number
        label: Width
      - name: inline
        type: boolean
        label: Inline

  - label: Drawer
    tagName: Drawer
    category: Containers
    description: A panel that slides in from a screen edge.
    docsUrl: https://geist-ui.dev/en-us/components/drawer
    snippet: |
      <Drawer visible={true} placement="right">
          <Drawer.Title>Drawer title</Drawer.Title>
          <Drawer.Subtitle>A short description for the drawer.</Drawer.Subtitle>
          <Drawer.Content>
            <Text>Drawer body content goes here.</Text>
          </Drawer.Content>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: visible
        type: boolean
        label: Visible
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }

  - label: Modal
    tagName: Modal
    category: Containers
    description: A dialog rendered above the page.
    docsUrl: https://geist-ui.dev/en-us/components/modal
    snippet: |
      <Modal visible={true}>
          <Modal.Title>Modal title</Modal.Title>
          <Modal.Subtitle>A short description for the modal.</Modal.Subtitle>
          <Modal.Content>
            <Text>Modal body content goes here.</Text>
          </Modal.Content>
          <Modal.Action passive>Cancel</Modal.Action>
          <Modal.Action>Submit</Modal.Action>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: visible
        type: boolean
        label: Visible
      - name: width
        type: string
        label: Width
      - name: disableBackdropClick
        type: boolean
        label: Disable backdrop click

  # --- Feedback & status ---
  - label: Tag
    tagName: Tag
    category: Feedback
    description: A compact label for categorising or marking content.
    docsUrl: https://geist-ui.dev/en-us/components/tag
    snippet: <Tag type="success">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: Dark, value: dark }
          - { label: Lite, value: lite }
      - name: invert
        type: boolean
        label: Invert

  - label: Badge
    tagName: Badge
    category: Feedback
    description: A small count or status indicator.
    docsUrl: https://geist-ui.dev/en-us/components/badge
    snippet: <Badge type="success">5</Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: scale
        type: number
        label: Scale

  - label: Note
    tagName: Note
    category: Feedback
    description: A highlighted block for tips, warnings and notices.
    docsUrl: https://geist-ui.dev/en-us/components/note
    snippet: <Note>Note content</Note>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: label
        type: string
        label: Label
      - name: filled
        type: boolean
        label: Filled

  - label: Dot
    tagName: Dot
    category: Feedback
    description: A small status dot with an optional label.
    docsUrl: https://geist-ui.dev/en-us/components/dot
    snippet: <Dot type="success">Online</Dot>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }

  - label: Progress
    tagName: Progress
    category: Feedback
    description: A linear progress bar.
    docsUrl: https://geist-ui.dev/en-us/components/progress
    snippet: <Progress value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }

  - label: Capacity
    tagName: Capacity
    category: Feedback
    description: A compact gauge showing used versus total capacity.
    docsUrl: https://geist-ui.dev/en-us/components/capacity
    snippet: <Capacity value={75} />
    props:
      - name: value
        type: number
        label: Value
      - name: limit
        type: number
        label: Limit
      - name: color
        type: color
        label: Color

  - label: Loading
    tagName: Loading
    category: Feedback
    description: An animated dots indicator for pending content.
    docsUrl: https://geist-ui.dev/en-us/components/loading
    snippet: <Loading>Loading</Loading>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: color
        type: color
        label: Color
      - name: spaceRatio
        type: number
        label: Space ratio

  - label: Spinner
    tagName: Spinner
    category: Feedback
    description: A circular spinning loading indicator.
    docsUrl: https://geist-ui.dev/en-us/components/spinner
    snippet: <Spinner />
    props:
      - name: scale
        type: number
        label: Scale

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    description: A small floating label shown on hover or click.
    docsUrl: https://geist-ui.dev/en-us/components/tooltip
    snippet: <Tooltip text="Helpful hint">Hover me</Tooltip>
    props:
      - name: children
        type: expression
        label: Trigger
      - name: text
        type: expression
        label: Tooltip text
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: Dark, value: dark }
          - { label: Lite, value: lite }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: trigger
        type: string
        label: Trigger event
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }

  - label: Popover
    tagName: Popover
    category: Feedback
    description: Rich floating content anchored to a trigger.
    docsUrl: https://geist-ui.dev/en-us/components/popover
    snippet: |
      <Popover content={<Popover.Item>Menu item</Popover.Item>}>
          <Link>Open popover</Link>
        </Popover>
    props:
      - name: children
        type: expression
        label: Trigger
      - name: content
        type: expression
        label: Content
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: trigger
        type: string
        label: Trigger event
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }

  # --- Data display ---
  - label: Avatar
    tagName: Avatar
    category: Data
    description: A user avatar with image or text fallback.
    docsUrl: https://geist-ui.dev/en-us/components/avatar
    snippet: <Avatar text="DW" />
    props:
      - name: text
        type: string
        label: Initials
      - name: src
        type: string
        label: Image
      - name: scale
        type: number
        label: Scale
      - name: isSquare
        type: boolean
        label: Square

  - label: Avatar Group
    tagName: Avatar.Group
    category: Data
    description: A stacked group of avatars with an optional count.
    docsUrl: https://geist-ui.dev/en-us/components/avatar
    snippet: |
      <Avatar.Group count={3}>
          <Avatar text="AB" stacked />
          <Avatar text="CD" stacked />
          <Avatar text="EF" stacked />
        </Avatar.Group>
    props:
      - name: children
        type: expression
        label: Avatars
      - name: count
        type: number
        label: Count

  - label: User
    tagName: User
    category: Data
    description: A user identity row with avatar, name and detail text.
    docsUrl: https://geist-ui.dev/en-us/components/user
    snippet: <User src="https://i.pravatar.cc/80" name="Dominic White">Designer</User>
    props:
      - name: children
        type: expression
        label: Detail text
      - name: name
        type: string
        label: Name
      - name: src
        type: string
        label: Image
      - name: text
        type: string
        label: Avatar text

  - label: Table
    tagName: Table
    category: Data
    description: A data table with typed columns.
    docsUrl: https://geist-ui.dev/en-us/components/table
    snippet: |
      <Table data={[{ name: 'Alpha', role: 'Admin' }, { name: 'Beta', role: 'Editor' }]}>
          <Table.Column prop="name" label="Name" />
          <Table.Column prop="role" label="Role" />
        </Table>
    props:
      - name: children
        type: expression
        label: Columns
      - name: data
        type: expression
        label: Data
      - name: hover
        type: boolean
        label: Hover
      - name: emptyText
        type: string
        label: Empty text

  - label: Description
    tagName: Description
    category: Data
    description: A labelled value pair for displaying metadata.
    docsUrl: https://geist-ui.dev/en-us/components/description
    snippet: <Description title="Email" content="hi@example.com" />
    props:
      - name: title
        type: expression
        label: Title
      - name: content
        type: expression
        label: Content

  - label: Tree
    tagName: Tree
    category: Data
    description: A file-system style hierarchical tree.
    docsUrl: https://geist-ui.dev/en-us/components/tree
    snippet: |
      <Tree>
          <Tree.Folder name="src">
            <Tree.File name="index.ts" />
            <Tree.File name="app.tsx" />
          </Tree.Folder>
          <Tree.File name="README.md" />
        </Tree>
    props:
      - name: children
        type: expression
        label: Nodes
      - name: initialExpand
        type: boolean
        label: Initial expand

  - label: Pagination
    tagName: Pagination
    category: Data
    description: Navigation controls for paginated content.
    docsUrl: https://geist-ui.dev/en-us/components/pagination
    snippet: <Pagination count={10} initialPage={1} />
    props:
      - name: count
        type: number
        label: Count
      - name: initialPage
        type: number
        label: Initial page
      - name: limit
        type: number
        label: Limit

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Data
    description: A trail showing the current location in a hierarchy.
    docsUrl: https://geist-ui.dev/en-us/components/breadcrumbs
    snippet: |
      <Breadcrumbs>
          <Breadcrumbs.Item href="#">Home</Breadcrumbs.Item>
          <Breadcrumbs.Item href="#">Projects</Breadcrumbs.Item>
          <Breadcrumbs.Item>Statecraft</Breadcrumbs.Item>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: separator
        type: string
        label: Separator

  - label: Image
    tagName: Image
    category: Data
    description: A responsive image with skeleton loading.
    docsUrl: https://geist-ui.dev/en-us/components/image
    snippet: <Image src="https://picsum.photos/400/240" width={400} height={240} />
    props:
      - name: src
        type: string
        label: Source
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: disableSkeleton
        type: boolean
        label: Disable skeleton

  # --- Typography ---
  - label: Text
    tagName: Text
    category: Text
    description: Typographic text with heading and color variants.
    docsUrl: https://geist-ui.dev/en-us/components/text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: h1
        type: boolean
        label: h1
      - name: h2
        type: boolean
        label: h2
      - name: h3
        type: boolean
        label: h3
      - name: h4
        type: boolean
        label: h4
      - name: p
        type: boolean
        label: Paragraph
      - name: b
        type: boolean
        label: Bold
      - name: small
        type: boolean
        label: Small
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }

  - label: Display
    tagName: Display
    category: Text
    description: A figure block for showcasing content with a caption.
    docsUrl: https://geist-ui.dev/en-us/components/display
    snippet: |
      <Display shadow caption="A captioned showcase block.">
          <Image src="https://picsum.photos/480/240" width={480} height={240} />
        </Display>
    props:
      - name: children
        type: expression
        label: Content
      - name: caption
        type: expression
        label: Caption
      - name: shadow
        type: boolean
        label: Shadow

  - label: Link
    tagName: Link
    category: Text
    description: A hyperlink with optional theme color and underline.
    docsUrl: https://geist-ui.dev/en-us/components/link
    snippet: <Link href="#" color>Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: color
        type: boolean
        label: Themed color
      - name: underline
        type: boolean
        label: Underline
      - name: icon
        type: boolean
        label: External icon

  - label: Code
    tagName: Code
    category: Text
    description: Inline or block monospaced code.
    docsUrl: https://geist-ui.dev/en-us/components/code
    snippet: <Code>npm install</Code>
    props:
      - name: children
        type: expression
        label: Code
      - name: block
        type: boolean
        label: Block
      - name: name
        type: string
        label: Name
      - name: classic
        type: boolean
        label: Classic

  - label: Keyboard
    tagName: Keyboard
    category: Text
    description: Renders a keyboard shortcut combination.
    docsUrl: https://geist-ui.dev/en-us/components/keyboard
    snippet: <Keyboard command>C</Keyboard>
    props:
      - name: children
        type: expression
        label: Key
      - name: command
        type: boolean
        label: Command
      - name: shift
        type: boolean
        label: Shift
      - name: ctrl
        type: boolean
        label: Control
      - name: option
        type: boolean
        label: Option

  - label: Snippet
    tagName: Snippet
    category: Text
    description: A copyable command or code snippet.
    docsUrl: https://geist-ui.dev/en-us/components/snippet
    snippet: <Snippet text="npm i @geist-ui/core" width="300px" />
    props:
      - name: text
        type: expression
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: Dark, value: dark }
          - { label: Lite, value: lite }
      - name: filled
        type: boolean
        label: Filled
      - name: symbol
        type: string
        label: Symbol
      - name: width
        type: string
        label: Width
`;
