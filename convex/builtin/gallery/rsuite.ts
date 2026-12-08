export const RSUITE_YAML = `name: RSuite
# React Suite — comprehensive component library for enterprise dashboards.
# Ships CSS as a single stylesheet.
#
# Roster verified against the package's actual exports at the pinned v5.79.1 —
# every listed component resolves to a top-level export (or a dotted
# sub-component of one). Icon-typed props expect a React element from the
# separate @rsuite/icons package, so they are modelled as \`expression\` (pass
# e.g. <GearIcon />) rather than \`type: icon\`.
source:
  npm: "rsuite"
  version: "5.79.1"

scope:
  # Buttons
  - Button
  - IconButton
  - ButtonGroup
  - ButtonToolbar
  # Forms
  - Input
  - InputNumber
  - InputGroup
  - InputPicker
  - Checkbox
  - CheckboxGroup
  - Toggle
  - Radio
  - RadioGroup
  - Slider
  - RangeSlider
  - Rate
  - Uploader
  - Form
  # Pickers
  - SelectPicker
  - CheckPicker
  - TagPicker
  - Cascader
  - MultiCascader
  - TreePicker
  - CheckTreePicker
  - DatePicker
  - DateRangePicker
  - AutoComplete
  # Containers
  - Panel
  - PanelGroup
  - Divider
  - Container
  - Header
  - Content
  - Sidebar
  - Footer
  - FlexboxGrid
  - Grid
  - Row
  - Col
  - Stack
  - HStack
  - VStack
  - Card
  - Modal
  - Drawer
  - Popover
  - Tooltip
  - Whisper
  # Feedback
  - Tag
  - Badge
  - Message
  - Notification
  - Loader
  - Progress
  - Placeholder
  # Data
  - Avatar
  - AvatarGroup
  - List
  - Table
  - Pagination
  - Calendar
  - Timeline
  - Stat
  # Navigation
  - Nav
  - Navbar
  - Sidenav
  - Breadcrumb
  - Dropdown
  - Steps
  - Tabs
  # Typography
  - Text
  - Heading
  - Highlight

scopeNamespace: RSuite

stylesheets:
  - "https://esm.sh/rsuite@5.79.1/dist/rsuite.min.css"

tokens:
  colors:
    Primary: "#3498ff"
    Red: "#f44336"
    Orange: "#fa8900"
    Yellow: "#ffb300"
    Green: "#4caf50"
    Cyan: "#00bcd4"
    Blue: "#2196f3"
    Violet: "#673ab7"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button appearance="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Link, value: link }
          - { label: Subtle, value: subtle }
          - { label: Ghost, value: ghost }
      - name: color
        type: string
        label: Color
        options:
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Yellow, value: yellow }
          - { label: Green, value: green }
          - { label: Cyan, value: cyan }
          - { label: Blue, value: blue }
          - { label: Violet, value: violet }
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: block
        type: boolean
        label: Block
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: startIcon
        type: expression
        label: Start Icon

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton appearance="primary">Action</IconButton>
    props:
      - name: icon
        type: expression
        label: Icon
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Link, value: link }
          - { label: Subtle, value: subtle }
          - { label: Ghost, value: ghost }
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: circle
        type: boolean
        label: Circle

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
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: vertical
        type: boolean
        label: Vertical
      - name: justified
        type: boolean
        label: Justified

  - label: ButtonToolbar
    tagName: ButtonToolbar
    category: Buttons
    snippet: |
      <ButtonToolbar>
          <Button appearance="primary">Save</Button>
          <Button appearance="default">Cancel</Button>
        </ButtonToolbar>
    props:
      - name: children
        type: expression
        label: Buttons

  # ============================ Forms ============================
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: as
        type: string
        label: As
        options:
          - { label: Input, value: input }
          - { label: Textarea, value: textarea }
      - name: type
        type: string
        label: Type
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputNumber
    tagName: InputNumber
    category: Forms
    snippet: <InputNumber defaultValue={10} min={0} max={100} />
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
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }

  - label: InputGroup
    tagName: InputGroup
    category: Forms
    snippet: |
      <InputGroup>
          <Input placeholder="Search" />
          <InputGroup.Addon>.com</InputGroup.Addon>
        </InputGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: inside
        type: boolean
        label: Inside

  - label: InputPicker
    tagName: InputPicker
    category: Forms
    snippet: |
      <InputPicker data={[{ label: 'Apple', value: 'apple' }, { label: 'Pear', value: 'pear' }]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: creatable
        type: boolean
        label: Creatable
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox>Option</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: inline
        type: boolean
        label: Inline

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    snippet: |
      <CheckboxGroup name="group">
          <Checkbox value="a">Option A</Checkbox>
          <Checkbox value="b">Option B</Checkbox>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Checkboxes
      - name: value
        type: expression
        label: Value
      - name: inline
        type: boolean
        label: Inline

  - label: Toggle
    tagName: Toggle
    category: Forms
    snippet: <Toggle defaultChecked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
      - name: disabled
        type: boolean
        label: Disabled
      - name: checkedChildren
        type: expression
        label: Checked Label
      - name: unCheckedChildren
        type: expression
        label: Unchecked Label

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="a">Option</Radio>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup name="group" value="a">
          <Radio value="a">Option A</Radio>
          <Radio value="b">Option B</Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Radios
      - name: value
        type: string
        label: Value
      - name: inline
        type: boolean
        label: Inline
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Picker, value: picker }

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
      - name: graduated
        type: boolean
        label: Graduated
      - name: progress
        type: boolean
        label: Progress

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

  - label: Rate
    tagName: Rate
    category: Forms
    snippet: <Rate defaultValue={3} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: allowHalf
        type: boolean
        label: Allow Half
      - name: readOnly
        type: boolean
        label: Read Only

  - label: Uploader
    tagName: Uploader
    category: Forms
    snippet: |
      <Uploader action="//jsonplaceholder.typicode.com/posts/">
          <Button>Upload</Button>
        </Uploader>
    props:
      - name: action
        type: string
        label: Action
      - name: listType
        type: string
        label: List Type
        options:
          - { label: Text, value: text }
          - { label: Picture text, value: picture-text }
          - { label: Picture, value: picture }
      - name: multiple
        type: boolean
        label: Multiple
      - name: draggable
        type: boolean
        label: Draggable

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form layout="vertical">
          <Form.Group>
            <Form.ControlLabel>Email</Form.ControlLabel>
            <Form.Control name="email" />
            <Form.HelpText>We never share it.</Form.HelpText>
          </Form.Group>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
          - { label: Inline, value: inline }
      - name: fluid
        type: boolean
        label: Fluid

  - label: Form.Group
    tagName: Form.Group
    category: Forms
    snippet: |
      <Form.Group>
          <Form.ControlLabel>Name</Form.ControlLabel>
          <Form.Control name="name" />
        </Form.Group>
    props:
      - name: children
        type: expression
        label: Content

  - label: Form.Control
    tagName: Form.Control
    category: Forms
    snippet: <Form.Control name="name" />
    props:
      - name: name
        type: string
        label: Name

  - label: Form.ControlLabel
    tagName: Form.ControlLabel
    category: Forms
    snippet: <Form.ControlLabel>Label</Form.ControlLabel>
    props:
      - name: children
        type: expression
        label: Text

  - label: Form.HelpText
    tagName: Form.HelpText
    category: Forms
    snippet: <Form.HelpText>Helper text</Form.HelpText>
    props:
      - name: children
        type: expression
        label: Text

  # ============================ Pickers ============================
  - label: SelectPicker
    tagName: SelectPicker
    category: Pickers
    snippet: |
      <SelectPicker data={[{ label: 'Apple', value: 'apple' }, { label: 'Pear', value: 'pear' }]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: searchable
        type: boolean
        label: Searchable
      - name: cleanable
        type: boolean
        label: Cleanable
      - name: disabled
        type: boolean
        label: Disabled
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }

  - label: CheckPicker
    tagName: CheckPicker
    category: Pickers
    snippet: |
      <CheckPicker data={[{ label: 'Apple', value: 'apple' }, { label: 'Pear', value: 'pear' }]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: searchable
        type: boolean
        label: Searchable
      - name: countable
        type: boolean
        label: Countable

  - label: TagPicker
    tagName: TagPicker
    category: Pickers
    snippet: |
      <TagPicker data={[{ label: 'Apple', value: 'apple' }, { label: 'Pear', value: 'pear' }]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: creatable
        type: boolean
        label: Creatable

  - label: Cascader
    tagName: Cascader
    category: Pickers
    snippet: <Cascader data={[]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder

  - label: MultiCascader
    tagName: MultiCascader
    category: Pickers
    snippet: <MultiCascader data={[]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder

  - label: TreePicker
    tagName: TreePicker
    category: Pickers
    snippet: <TreePicker data={[]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder

  - label: CheckTreePicker
    tagName: CheckTreePicker
    category: Pickers
    snippet: <CheckTreePicker data={[]} placeholder="Select" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder

  - label: DatePicker
    tagName: DatePicker
    category: Pickers
    snippet: <DatePicker placeholder="Select date" />
    props:
      - name: value
        type: expression
        label: Value
      - name: format
        type: string
        label: Format
      - name: placeholder
        type: string
        label: Placeholder
      - name: oneTap
        type: boolean
        label: One Tap

  - label: DateRangePicker
    tagName: DateRangePicker
    category: Pickers
    snippet: <DateRangePicker placeholder="Select date range" />
    props:
      - name: value
        type: expression
        label: Value
      - name: format
        type: string
        label: Format
      - name: placeholder
        type: string
        label: Placeholder
      - name: showOneCalendar
        type: boolean
        label: Show One Calendar

  - label: AutoComplete
    tagName: AutoComplete
    category: Pickers
    snippet: <AutoComplete data={['Apple', 'Pear', 'Orange']} placeholder="Type to search" />
    props:
      - name: data
        type: expression
        label: Data
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder

  # ============================ Containers ============================
  - label: Panel
    tagName: Panel
    category: Containers
    snippet: |
      <Panel header="Panel title" bordered>
          Panel body content.
        </Panel>
    props:
      - name: header
        type: expression
        label: Header
      - name: children
        type: expression
        label: Content
      - name: bordered
        type: boolean
        label: Bordered
      - name: shaded
        type: boolean
        label: Shaded
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: bodyFill
        type: boolean
        label: Body Fill

  - label: PanelGroup
    tagName: PanelGroup
    category: Containers
    snippet: |
      <PanelGroup accordion bordered>
          <Panel header="Panel 1">Content one</Panel>
          <Panel header="Panel 2">Content two</Panel>
        </PanelGroup>
    props:
      - name: children
        type: expression
        label: Panels
      - name: accordion
        type: boolean
        label: Accordion
      - name: bordered
        type: boolean
        label: Bordered

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: children
        type: expression
        label: Label
      - name: vertical
        type: boolean
        label: Vertical

  - label: Container
    tagName: Container
    category: Containers
    snippet: |
      <Container>
          <Header>Header</Header>
          <Content>Content</Content>
          <Footer>Footer</Footer>
        </Container>
    props:
      - name: children
        type: expression
        label: Content

  - label: Header
    tagName: Header
    category: Containers
    snippet: <Header>Header</Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Content
    tagName: Content
    category: Containers
    snippet: <Content>Content</Content>
    props:
      - name: children
        type: expression
        label: Content

  - label: Sidebar
    tagName: Sidebar
    category: Containers
    snippet: <Sidebar width={260}>Sidebar</Sidebar>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: number
        label: Width
      - name: collapsible
        type: boolean
        label: Collapsible

  - label: Footer
    tagName: Footer
    category: Containers
    snippet: <Footer>Footer</Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: FlexboxGrid
    tagName: FlexboxGrid
    category: Containers
    snippet: |
      <FlexboxGrid justify="space-between">
          <FlexboxGrid.Item colspan={6}>One</FlexboxGrid.Item>
          <FlexboxGrid.Item colspan={6}>Two</FlexboxGrid.Item>
        </FlexboxGrid>
    props:
      - name: children
        type: expression
        label: Items
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Center, value: center }
          - { label: Space around, value: space-around }
          - { label: Space between, value: space-between }
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Middle, value: middle }
          - { label: Bottom, value: bottom }

  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
      <Grid fluid>
          <Row>
            <Col xs={12}>Left</Col>
            <Col xs={12}>Right</Col>
          </Row>
        </Grid>
    props:
      - name: children
        type: expression
        label: Rows
      - name: fluid
        type: boolean
        label: Fluid

  - label: Row
    tagName: Row
    category: Containers
    snippet: |
      <Row>
          <Col xs={12}>Left</Col>
          <Col xs={12}>Right</Col>
        </Row>
    props:
      - name: children
        type: expression
        label: Columns

  - label: Col
    tagName: Col
    category: Containers
    snippet: <Col xs={12}>Column</Col>
    props:
      - name: children
        type: expression
        label: Content
      - name: xs
        type: number
        label: XS Span
      - name: sm
        type: number
        label: SM Span
      - name: md
        type: number
        label: MD Span
      - name: lg
        type: number
        label: LG Span

  - label: Stack
    tagName: Stack
    category: Containers
    snippet: |
      <Stack spacing={8}>
          <Button>One</Button>
          <Button>Two</Button>
        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: number
        label: Spacing
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: alignItems
        type: string
        label: Align Items
        options:
          - { label: Flex start, value: flex-start }
          - { label: Center, value: center }
          - { label: Flex end, value: flex-end }
      - name: wrap
        type: boolean
        label: Wrap

  - label: HStack
    tagName: HStack
    category: Containers
    snippet: |
      <HStack spacing={8}>
          <Button>One</Button>
          <Button>Two</Button>
        </HStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: number
        label: Spacing
      - name: wrap
        type: boolean
        label: Wrap

  - label: VStack
    tagName: VStack
    category: Containers
    snippet: |
      <VStack spacing={8}>
          <Button>One</Button>
          <Button>Two</Button>
        </VStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: number
        label: Spacing
      - name: wrap
        type: boolean
        label: Wrap

  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card width={320} shaded bordered>
          Card content
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: shaded
        type: boolean
        label: Shaded
      - name: bordered
        type: boolean
        label: Bordered
      - name: width
        type: number
        label: Width

  - label: Modal
    tagName: Modal
    category: Containers
    snippet: |
      <Modal open size="sm">
          <Modal.Header><Modal.Title>Modal title</Modal.Title></Modal.Header>
          <Modal.Body>Modal content goes here.</Modal.Body>
          <Modal.Footer>
            <Button appearance="primary">Ok</Button>
          </Modal.Footer>
        </Modal>
    props:
      - name: open
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: Full, value: full }
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: children
        type: expression
        label: Content

  - label: Drawer
    tagName: Drawer
    category: Containers
    snippet: |
      <Drawer open placement="right">
          <Drawer.Header><Drawer.Title>Drawer title</Drawer.Title></Drawer.Header>
          <Drawer.Body>Drawer content goes here.</Drawer.Body>
        </Drawer>
    props:
      - name: open
        type: boolean
        label: Open
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: Full, value: full }
      - name: children
        type: expression
        label: Content

  - label: Popover
    tagName: Popover
    category: Containers
    snippet: |
      <Popover title="Title" arrow>
          Popover content goes here.
        </Popover>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: arrow
        type: boolean
        label: Arrow

  - label: Whisper
    tagName: Whisper
    category: Containers
    snippet: |
      <Whisper trigger="hover" placement="top" speaker={<Tooltip>Tooltip text</Tooltip>}>
          <Button>Hover me</Button>
        </Whisper>
    props:
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }
          - { label: Focus, value: focus }
          - { label: Active, value: active }
      - name: placement
        type: string
        label: Placement
      - name: speaker
        type: expression
        label: Speaker
      - name: children
        type: expression
        label: Trigger Element

  # ============================ Feedback ============================
  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag color="blue">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Yellow, value: yellow }
          - { label: Green, value: green }
          - { label: Cyan, value: cyan }
          - { label: Blue, value: blue }
          - { label: Violet, value: violet }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: closable
        type: boolean
        label: Closable

  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge content="New" />
    props:
      - name: content
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Yellow, value: yellow }
          - { label: Green, value: green }
          - { label: Cyan, value: cyan }
          - { label: Blue, value: blue }
          - { label: Violet, value: violet }
      - name: maxCount
        type: number
        label: Max Count

  - label: Message
    tagName: Message
    category: Feedback
    snippet: <Message type="info" header="Informational">Message body content.</Message>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: header
        type: string
        label: Header
      - name: showIcon
        type: boolean
        label: Show Icon
      - name: closable
        type: boolean
        label: Closable
      - name: bordered
        type: boolean
        label: Bordered

  - label: Notification
    tagName: Notification
    category: Feedback
    snippet: <Notification type="info" header="Notice">Notification content goes here.</Notification>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: closable
        type: boolean
        label: Closable

  - label: Loader
    tagName: Loader
    category: Feedback
    snippet: <Loader content="Loading..." />
    props:
      - name: content
        type: string
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: speed
        type: string
        label: Speed
        options:
          - { label: Normal, value: normal }
          - { label: Fast, value: fast }
          - { label: Slow, value: slow }
      - name: vertical
        type: boolean
        label: Vertical
      - name: backdrop
        type: boolean
        label: Backdrop

  - label: Progress.Line
    tagName: Progress.Line
    category: Feedback
    snippet: <Progress.Line percent={60} status="active" />
    props:
      - name: percent
        type: number
        label: Percent
      - name: status
        type: string
        label: Status
        options:
          - { label: Success, value: success }
          - { label: Fail, value: fail }
          - { label: Active, value: active }
      - name: strokeColor
        type: color
        label: Stroke Color
      - name: showInfo
        type: boolean
        label: Show Info

  - label: Progress.Circle
    tagName: Progress.Circle
    category: Feedback
    snippet: |
      <div style={{ width: 120 }}>
          <Progress.Circle percent={60} status="active" />
        </div>
    props:
      - name: percent
        type: number
        label: Percent
      - name: status
        type: string
        label: Status
        options:
          - { label: Success, value: success }
          - { label: Fail, value: fail }
          - { label: Active, value: active }
      - name: strokeColor
        type: color
        label: Stroke Color
      - name: strokeWidth
        type: number
        label: Stroke Width

  - label: Placeholder.Paragraph
    tagName: Placeholder.Paragraph
    category: Feedback
    snippet: <Placeholder.Paragraph rows={3} active />
    props:
      - name: rows
        type: number
        label: Rows
      - name: active
        type: boolean
        label: Active

  - label: Placeholder.Grid
    tagName: Placeholder.Grid
    category: Feedback
    snippet: <Placeholder.Grid rows={3} columns={3} active />
    props:
      - name: rows
        type: number
        label: Rows
      - name: active
        type: boolean
        label: Active

  - label: Placeholder.Graph
    tagName: Placeholder.Graph
    category: Feedback
    snippet: <Placeholder.Graph active />
    props:
      - name: active
        type: boolean
        label: Active

  # ============================ Data ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar circle>DW</Avatar>
    props:
      - name: children
        type: expression
        label: Content
      - name: src
        type: string
        label: Image
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: circle
        type: boolean
        label: Circle
      - name: color
        type: string
        label: Color
      - name: bordered
        type: boolean
        label: Bordered

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup spacing={6} stack>
          <Avatar circle>A</Avatar>
          <Avatar circle>B</Avatar>
          <Avatar circle>C</Avatar>
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Avatars
      - name: spacing
        type: number
        label: Spacing
      - name: stack
        type: boolean
        label: Stack

  - label: List
    tagName: List
    category: Data
    snippet: |
      <List bordered hover>
          <List.Item index={1}>First item</List.Item>
          <List.Item index={2}>Second item</List.Item>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: bordered
        type: boolean
        label: Bordered
      - name: hover
        type: boolean
        label: Hover
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }

  - label: List.Item
    tagName: List.Item
    category: Data
    snippet: <List.Item index={1}>List item</List.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: index
        type: number
        label: Index

  - label: Table
    tagName: Table
    category: Data
    description: Data-heavy table — this snippet is a minimal static example.
    snippet: |
      <Table height={200} data={[{ name: 'Dom White', role: 'Designer' }, { name: 'Ada Lovelace', role: 'Engineer' }]}>
          <Table.Column width={160}>
            <Table.HeaderCell>Name</Table.HeaderCell>
            <Table.Cell dataKey="name" />
          </Table.Column>
          <Table.Column width={160} flexGrow={1}>
            <Table.HeaderCell>Role</Table.HeaderCell>
            <Table.Cell dataKey="role" />
          </Table.Column>
        </Table>
    props:
      - name: data
        type: expression
        label: Data
      - name: height
        type: number
        label: Height
      - name: bordered
        type: boolean
        label: Bordered
      - name: cellBordered
        type: boolean
        label: Cell Bordered
      - name: virtualized
        type: boolean
        label: Virtualized
      - name: loading
        type: boolean
        label: Loading

  - label: Pagination
    tagName: Pagination
    category: Data
    snippet: <Pagination total={120} limit={10} activePage={1} />
    props:
      - name: total
        type: number
        label: Total
      - name: limit
        type: number
        label: Limit
      - name: activePage
        type: number
        label: Active Page
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }

  - label: Calendar
    tagName: Calendar
    category: Data
    snippet: <Calendar bordered compact />
    props:
      - name: value
        type: expression
        label: Value
      - name: bordered
        type: boolean
        label: Bordered
      - name: compact
        type: boolean
        label: Compact

  - label: Timeline
    tagName: Timeline
    category: Data
    snippet: |
      <Timeline>
          <Timeline.Item>Order placed</Timeline.Item>
          <Timeline.Item>Order shipped</Timeline.Item>
          <Timeline.Item>Order delivered</Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Items
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Alternate, value: alternate }
      - name: endless
        type: boolean
        label: Endless

  - label: Stat
    tagName: Stat
    category: Data
    snippet: |
      <Stat bordered>
          <Stat.Label>Active users</Stat.Label>
          <Stat.Value>1,128</Stat.Value>
        </Stat>
    props:
      - name: children
        type: expression
        label: Content
      - name: bordered
        type: boolean
        label: Bordered

  # ============================ Navigation ============================
  - label: Nav
    tagName: Nav
    category: Navigation
    snippet: |
      <Nav appearance="tabs" activeKey="1">
          <Nav.Item eventKey="1">Home</Nav.Item>
          <Nav.Item eventKey="2">News</Nav.Item>
          <Nav.Item eventKey="3">Settings</Nav.Item>
        </Nav>
    props:
      - name: children
        type: expression
        label: Items
      - name: activeKey
        type: string
        label: Active Key
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
          - { label: Tabs, value: tabs }
      - name: justified
        type: boolean
        label: Justified
      - name: vertical
        type: boolean
        label: Vertical

  - label: Nav.Item
    tagName: Nav.Item
    category: Navigation
    snippet: <Nav.Item eventKey="1">Item</Nav.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: eventKey
        type: string
        label: Event Key
      - name: icon
        type: expression
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar>
          <Navbar.Brand>Statecraft</Navbar.Brand>
          <Nav>
            <Nav.Item>Home</Nav.Item>
            <Nav.Item>News</Nav.Item>
          </Nav>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Inverse, value: inverse }
          - { label: Subtle, value: subtle }

  - label: Sidenav
    tagName: Sidenav
    category: Navigation
    snippet: |
      <Sidenav expanded>
          <Sidenav.Body>
            <Nav>
              <Nav.Item eventKey="1">Dashboard</Nav.Item>
              <Nav.Item eventKey="2">Reports</Nav.Item>
            </Nav>
          </Sidenav.Body>
        </Sidenav>
    props:
      - name: children
        type: expression
        label: Content
      - name: expanded
        type: boolean
        label: Expanded
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Inverse, value: inverse }
          - { label: Subtle, value: subtle }

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <Breadcrumb.Item href="#">Home</Breadcrumb.Item>
          <Breadcrumb.Item href="#">Library</Breadcrumb.Item>
          <Breadcrumb.Item active>Data</Breadcrumb.Item>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Items
      - name: separator
        type: expression
        label: Separator
      - name: maxItems
        type: number
        label: Max Items

  - label: Breadcrumb.Item
    tagName: Breadcrumb.Item
    category: Navigation
    snippet: <Breadcrumb.Item href="#">Page</Breadcrumb.Item>
    props:
      - name: href
        type: string
        label: Href
      - name: active
        type: boolean
        label: Active
      - name: children
        type: expression
        label: Label

  - label: Dropdown
    tagName: Dropdown
    category: Navigation
    snippet: |
      <Dropdown title="Menu">
          <Dropdown.Item>New File</Dropdown.Item>
          <Dropdown.Item>Open</Dropdown.Item>
          <Dropdown.Item>Save</Dropdown.Item>
        </Dropdown>
    props:
      - name: title
        type: expression
        label: Title
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Link, value: link }
          - { label: Subtle, value: subtle }
          - { label: Ghost, value: ghost }
      - name: placement
        type: string
        label: Placement
      - name: children
        type: expression
        label: Items

  - label: Dropdown.Item
    tagName: Dropdown.Item
    category: Navigation
    snippet: <Dropdown.Item>Menu item</Dropdown.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: expression
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Steps
    tagName: Steps
    category: Navigation
    snippet: |
      <Steps current={1}>
          <Steps.Item title="Finished" description="Description" />
          <Steps.Item title="In Progress" description="Description" />
          <Steps.Item title="Waiting" description="Description" />
        </Steps>
    props:
      - name: current
        type: number
        label: Current
      - name: vertical
        type: boolean
        label: Vertical
      - name: small
        type: boolean
        label: Small
      - name: children
        type: expression
        label: Steps

  - label: Steps.Item
    tagName: Steps.Item
    category: Navigation
    snippet: <Steps.Item title="Step" description="Description" />
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description
      - name: status
        type: string
        label: Status
        options:
          - { label: Finish, value: finish }
          - { label: Wait, value: wait }
          - { label: Process, value: process }
          - { label: Error, value: error }

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs defaultActiveKey="1" appearance="tabs">
          <Tabs.Tab eventKey="1" title="Tab 1">Content one</Tabs.Tab>
          <Tabs.Tab eventKey="2" title="Tab 2">Content two</Tabs.Tab>
        </Tabs>
    props:
      - name: defaultActiveKey
        type: string
        label: Default Active Key
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Tabs, value: tabs }
          - { label: Subtle, value: subtle }
          - { label: Pills, value: pills }
      - name: vertical
        type: boolean
        label: Vertical
      - name: children
        type: expression
        label: Tabs

  # ============================ Typography ============================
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
          - { label: Large, value: lg }
          - { label: Medium, value: md }
          - { label: Small, value: sm }
          - { label: Extra small, value: xs }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Extrabold, value: extrabold }
          - { label: Bold, value: bold }
          - { label: Semibold, value: semibold }
          - { label: Regular, value: regular }
          - { label: Medium, value: medium }
          - { label: Light, value: light }
      - name: color
        type: string
        label: Color
      - name: muted
        type: boolean
        label: Muted

  - label: Heading
    tagName: Heading
    category: Text
    snippet: <Heading level={2}>Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: level
        type: number
        label: Level
        options:
          - { label: H1, value: 1 }
          - { label: H2, value: 2 }
          - { label: H3, value: 3 }
          - { label: H4, value: 4 }
          - { label: H5, value: 5 }
          - { label: H6, value: 6 }

  - label: Highlight
    tagName: Highlight
    category: Text
    snippet: <Highlight query={['design']}>Statecraft is a design tool.</Highlight>
    props:
      - name: children
        type: expression
        label: Text
      - name: query
        type: expression
        label: Query
`;
