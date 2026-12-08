export const ARCO_DESIGN_YAML = `name: Arco Design
# ByteDance's Arco Design — enterprise-scale component library. Ships its CSS
# with the package; we load it via esm.sh. Components use dot-namespaced
# compound names (Typography.Title, Input.TextArea, Card.Meta, …) so \`scope:\`
# registers the parent objects and the namespaced tagName is preserved.
#
# Roster verified against the package's actual exports at the pinned v2.65.0 —
# every listed component resolves to a top-level export (or a dotted
# sub-component of one). Icons come from @arco-design/web-react/icon, loaded as
# an additionalModule under the \`Icons\` namespace.
source:
  npm: "@arco-design/web-react"
  version: "2.65.0"

scope:
  - Button
  - Typography
  - Link
  - Input
  - InputNumber
  - InputTag
  - AutoComplete
  - Mentions
  - Select
  - Cascader
  - TreeSelect
  - Checkbox
  - Radio
  - Switch
  - Slider
  - Rate
  - DatePicker
  - TimePicker
  - ColorPicker
  - Transfer
  - Upload
  - Form
  - Card
  - Divider
  - Grid
  - Space
  - Layout
  - Collapse
  - Tabs
  - ResizeBox
  - Avatar
  - Tag
  - Badge
  - List
  - Table
  - Descriptions
  - Tree
  - Carousel
  - Comment
  - Statistic
  - Calendar
  - Image
  - Empty
  - Timeline
  - Popover
  - Alert
  - Progress
  - Spin
  - Skeleton
  - Result
  - Modal
  - Drawer
  - Tooltip
  - Menu
  - Breadcrumb
  - Dropdown
  - Pagination
  - Steps
  - Affix
  - Anchor
  - BackTop
  - PageHeader
  - Trigger

scopeNamespace: Arco

additionalModules:
  - npm: "@arco-design/web-react/icon"
    version: "2.65.0"
    scopeNamespace: Icons

stylesheets:
  - "https://esm.sh/@arco-design/web-react@2.65.0/dist/css/arco.min.css"

tokens:
  colors:
    Primary: "#165DFF"
    Success: "#00B42A"
    Warning: "#FF7D00"
    Danger: "#F53F3F"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button type="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Dashed, value: dashed }
          - { label: Text, value: text }
          - { label: Outline, value: outline }
      - name: status
        type: string
        label: Status
        options:
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Circle, value: circle }
          - { label: Round, value: round }
          - { label: Square, value: square }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [IconPlus, IconEdit, IconDelete, IconSearch, IconDownload, IconSettings]
        label: Icon
      - name: long
        type: boolean
        label: Long
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button Group
    tagName: Button.Group
    category: Buttons
    snippet: |
      <Button.Group>
          <Button>Left</Button>
          <Button>Middle</Button>
          <Button>Right</Button>
        </Button.Group>
    props:
      - name: children
        type: expression
        label: Buttons

  # ============================ Text ============================
  - label: Typography.Title
    tagName: Typography.Title
    category: Text
    snippet: <Typography.Title heading={3}>Title</Typography.Title>
    props:
      - name: children
        type: expression
        label: Text
      - name: heading
        type: number
        label: Heading
        options:
          - { label: H1, value: 1 }
          - { label: H2, value: 2 }
          - { label: H3, value: 3 }
          - { label: H4, value: 4 }
          - { label: H5, value: 5 }
          - { label: H6, value: 6 }
      - name: bold
        type: boolean
        label: Bold
      - name: type
        type: string
        label: Type
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }

  - label: Typography.Text
    tagName: Typography.Text
    category: Text
    snippet: <Typography.Text>Text</Typography.Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: bold
        type: boolean
        label: Bold
      - name: mark
        type: boolean
        label: Mark
      - name: underline
        type: boolean
        label: Underline
      - name: delete
        type: boolean
        label: Delete
      - name: code
        type: boolean
        label: Code
      - name: disabled
        type: boolean
        label: Disabled

  - label: Typography.Paragraph
    tagName: Typography.Paragraph
    category: Text
    snippet: <Typography.Paragraph>Paragraph text goes here.</Typography.Paragraph>
    props:
      - name: children
        type: expression
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: bold
        type: boolean
        label: Bold
      - name: blockquote
        type: boolean
        label: Blockquote
      - name: spacing
        type: string
        label: Spacing
        options:
          - { label: Default, value: default }
          - { label: Close, value: close }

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
      - name: status
        type: string
        label: Status
        options:
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
      - name: hoverable
        type: boolean
        label: Hoverable
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Forms ============================
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: status
        type: string
        label: Status
        options:
          - { label: Error, value: error }
          - { label: Warning, value: warning }
      - name: allowClear
        type: boolean
        label: Allow Clear
      - name: disabled
        type: boolean
        label: Disabled

  - label: Input.TextArea
    tagName: Input.TextArea
    category: Forms
    snippet: <Input.TextArea placeholder="Enter text" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: autoSize
        type: boolean
        label: Auto Size
      - name: maxLength
        type: number
        label: Max Length
      - name: showWordLimit
        type: boolean
        label: Show Word Limit
      - name: disabled
        type: boolean
        label: Disabled

  - label: Input.Search
    tagName: Input.Search
    category: Forms
    snippet: <Input.Search placeholder="Search" searchButton />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: searchButton
        type: boolean
        label: Search Button
      - name: loading
        type: boolean
        label: Loading
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }

  - label: Input.Password
    tagName: Input.Password
    category: Forms
    snippet: <Input.Password placeholder="Password" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: visibility
        type: boolean
        label: Visibility
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputNumber
    tagName: InputNumber
    category: Forms
    snippet: <InputNumber defaultValue={5} min={0} max={100} />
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
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Embed, value: embed }
          - { label: Button, value: button }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputTag
    tagName: InputTag
    category: Forms
    snippet: <InputTag placeholder="Enter tags" allowClear />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: expression
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: allowClear
        type: boolean
        label: Allow Clear
      - name: disabled
        type: boolean
        label: Disabled

  - label: AutoComplete
    tagName: AutoComplete
    category: Forms
    snippet: <AutoComplete placeholder="Type to search" data={['Beijing', 'Shanghai', 'Shenzhen']} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: data
        type: expression
        label: Data
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Mentions
    tagName: Mentions
    category: Forms
    snippet: <Mentions placeholder="Mention someone with @" options={['anne', 'ben', 'carol']} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: <Select placeholder="Select an option" options={['Beijing', 'Shanghai', 'Shenzhen']} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Multiple, value: multiple }
          - { label: Tags, value: tags }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: allowClear
        type: boolean
        label: Allow Clear
      - name: allowSearch
        type: boolean
        label: Allow Search
      - name: disabled
        type: boolean
        label: Disabled

  - label: Cascader
    tagName: Cascader
    category: Forms
    snippet: <Cascader placeholder="Please select" options={[]} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: TreeSelect
    tagName: TreeSelect
    category: Forms
    snippet: <TreeSelect placeholder="Please select" treeData={[]} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: treeData
        type: expression
        label: Tree Data
      - name: multiple
        type: boolean
        label: Multiple
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox>Accept</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox.Group
    tagName: Checkbox.Group
    category: Forms
    snippet: <Checkbox.Group options={['A', 'B', 'C']} />
    props:
      - name: options
        type: expression
        label: Options
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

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
      - name: type
        type: string
        label: Type
        options:
          - { label: Radio, value: radio }
          - { label: Button, value: button }
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio.Group
    tagName: Radio.Group
    category: Forms
    snippet: <Radio.Group options={['A', 'B', 'C']} />
    props:
      - name: options
        type: expression
        label: Options
      - name: type
        type: string
        label: Type
        options:
          - { label: Radio, value: radio }
          - { label: Button, value: button }
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch defaultChecked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: type
        type: string
        label: Type
        options:
          - { label: Circle, value: circle }
          - { label: Round, value: round }
          - { label: Line, value: line }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Default, value: default }
      - name: loading
        type: boolean
        label: Loading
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
      - name: range
        type: boolean
        label: Range
      - name: vertical
        type: boolean
        label: Vertical
      - name: marks
        type: expression
        label: Marks
      - name: disabled
        type: boolean
        label: Disabled

  - label: Rate
    tagName: Rate
    category: Forms
    snippet: <Rate defaultValue={3} />
    props:
      - name: value
        type: number
        label: Value
      - name: count
        type: number
        label: Count
      - name: allowHalf
        type: boolean
        label: Allow Half
      - name: allowClear
        type: boolean
        label: Allow Clear
      - name: readonly
        type: boolean
        label: Read Only

  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: <DatePicker placeholder="Select date" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Date, value: date }
          - { label: Week, value: week }
          - { label: Month, value: month }
          - { label: Year, value: year }
          - { label: Quarter, value: quarter }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: allowClear
        type: boolean
        label: Allow Clear
      - name: disabled
        type: boolean
        label: Disabled

  - label: TimePicker
    tagName: TimePicker
    category: Forms
    snippet: <TimePicker placeholder="Select time" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: format
        type: string
        label: Format
      - name: step
        type: expression
        label: Step
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: ColorPicker
    tagName: ColorPicker
    category: Forms
    snippet: <ColorPicker defaultValue="#165DFF" showText />
    props:
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: showText
        type: boolean
        label: Show Text
      - name: disabled
        type: boolean
        label: Disabled

  - label: Transfer
    tagName: Transfer
    category: Forms
    snippet: <Transfer dataSource={[]} titleTexts={['Source', 'Target']} showSearch />
    props:
      - name: dataSource
        type: expression
        label: Data Source
      - name: titleTexts
        type: expression
        label: Title Texts
      - name: showSearch
        type: boolean
        label: Show Search

  - label: Upload
    tagName: Upload
    category: Forms
    snippet: |
      <Upload action="/">
          <Button>Upload</Button>
        </Upload>
    props:
      - name: children
        type: expression
        label: Trigger
      - name: listType
        type: string
        label: List Type
        options:
          - { label: Text, value: text }
          - { label: Picture, value: picture }
          - { label: Picture card, value: picture-card }
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form.Item
    tagName: Form.Item
    category: Forms
    snippet: |
      <Form.Item label="Name" required>
          <Input placeholder="Enter your name" />
        </Form.Item>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Control
      - name: required
        type: boolean
        label: Required
      - name: extra
        type: string
        label: Extra

  # ============================ Containers / Layout ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card title="Card title" style={{ width: 360 }}>
          Card content goes here.
        </Card>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: bordered
        type: boolean
        label: Bordered
      - name: hoverable
        type: boolean
        label: Hoverable
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: default }
          - { label: Small, value: small }
      - name: extra
        type: expression
        label: Extra

  - label: Card.Meta
    tagName: Card.Meta
    category: Containers
    snippet: <Card.Meta title="Title" description="A short description." />
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description
      - name: avatar
        type: expression
        label: Avatar

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: children
        type: expression
        label: Label
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: type
        type: string
        label: Type
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Grid.Row
    tagName: Grid.Row
    category: Containers
    snippet: |
      <Grid.Row gutter={16}>
          <Grid.Col span={12}>Left</Grid.Col>
          <Grid.Col span={12}>Right</Grid.Col>
        </Grid.Row>
    props:
      - name: children
        type: expression
        label: Columns
      - name: gutter
        type: number
        label: Gutter
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Space around, value: space-around }
          - { label: Space between, value: space-between }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Stretch, value: stretch }

  - label: Grid.Col
    tagName: Grid.Col
    category: Containers
    snippet: <Grid.Col span={12}>Column</Grid.Col>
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

  - label: Space
    tagName: Space
    category: Containers
    snippet: |
      <Space>
          <Button>One</Button>
          <Button>Two</Button>
        </Space>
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
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: wrap
        type: boolean
        label: Wrap

  - label: Layout
    tagName: Layout
    category: Containers
    snippet: |
      <Layout>
          <Layout.Header>Header</Layout.Header>
          <Layout.Content>Content</Layout.Content>
          <Layout.Footer>Footer</Layout.Footer>
        </Layout>
    props:
      - name: children
        type: expression
        label: Content
      - name: hasSider
        type: boolean
        label: Has Sider

  - label: Collapse
    tagName: Collapse
    category: Containers
    snippet: |
      <Collapse defaultActiveKey={['1']}>
          <Collapse.Item header="Section 1" name="1">Panel one content</Collapse.Item>
          <Collapse.Item header="Section 2" name="2">Panel two content</Collapse.Item>
        </Collapse>
    props:
      - name: children
        type: expression
        label: Items
      - name: accordion
        type: boolean
        label: Accordion
      - name: bordered
        type: boolean
        label: Bordered
      - name: expandIconPosition
        type: string
        label: Expand Icon Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Collapse.Item
    tagName: Collapse.Item
    category: Containers
    snippet: <Collapse.Item header="Section" name="1">Panel content</Collapse.Item>
    props:
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Name
      - name: disabled
        type: boolean
        label: Disabled

  - label: Tabs
    tagName: Tabs
    category: Containers
    snippet: |
      <Tabs defaultActiveTab="1">
          <Tabs.TabPane key="1" title="Tab 1">Content one</Tabs.TabPane>
          <Tabs.TabPane key="2" title="Tab 2">Content two</Tabs.TabPane>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: type
        type: string
        label: Type
        options:
          - { label: Line, value: line }
          - { label: Card, value: card }
          - { label: Card gutter, value: card-gutter }
          - { label: Text, value: text }
          - { label: Rounded, value: rounded }
          - { label: Capsule, value: capsule }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: tabPosition
        type: string
        label: Tab Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Tabs.TabPane
    tagName: Tabs.TabPane
    category: Containers
    snippet: <Tabs.TabPane key="1" title="Tab">Tab content</Tabs.TabPane>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: key
        type: string
        label: Key
      - name: disabled
        type: boolean
        label: Disabled

  - label: ResizeBox
    tagName: ResizeBox
    category: Containers
    snippet: |
      <ResizeBox directions={['right']} style={{ width: 320, height: 120 }}>
          Resizable content
        </ResizeBox>
    props:
      - name: children
        type: expression
        label: Content
      - name: directions
        type: expression
        label: Directions

  # ============================ Data Display ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar>D</Avatar>
    props:
      - name: children
        type: expression
        label: Content
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Circle, value: circle }
          - { label: Square, value: square }
      - name: size
        type: number
        label: Size
      - name: triggerType
        type: string
        label: Trigger Type
        options:
          - { label: Button, value: button }
          - { label: Mask, value: mask }

  - label: Avatar.Group
    tagName: Avatar.Group
    category: Data
    snippet: |
      <Avatar.Group size={32}>
          <Avatar>A</Avatar>
          <Avatar>B</Avatar>
          <Avatar>C</Avatar>
        </Avatar.Group>
    props:
      - name: children
        type: expression
        label: Avatars
      - name: size
        type: number
        label: Size
      - name: maxCount
        type: number
        label: Max Count

  - label: Tag
    tagName: Tag
    category: Data
    snippet: <Tag color="arcoblue">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: color
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: bordered
        type: boolean
        label: Bordered
      - name: closable
        type: boolean
        label: Closable
      - name: checkable
        type: boolean
        label: Checkable
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [IconTag, IconStar, IconCheck]
        label: Icon

  - label: Badge
    tagName: Badge
    category: Data
    snippet: |
      <Badge count={5}>
          <Avatar shape="square">A</Avatar>
        </Badge>
    props:
      - name: count
        type: number
        label: Count
      - name: dot
        type: boolean
        label: Dot
      - name: status
        type: string
        label: Status
        options:
          - { label: Default, value: default }
          - { label: Processing, value: processing }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: color
        type: color
        label: Color
      - name: maxCount
        type: number
        label: Max Count
      - name: text
        type: string
        label: Text

  - label: List
    tagName: List
    category: Data
    snippet: <List bordered dataSource={['First item', 'Second item', 'Third item']} render={(item) => <List.Item>{item}</List.Item>} />
    props:
      - name: dataSource
        type: expression
        label: Data Source
      - name: bordered
        type: boolean
        label: Bordered
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: split
        type: boolean
        label: Split

  - label: Table
    tagName: Table
    category: Data
    description: Data-heavy table — this snippet is a minimal static example.
    snippet: |
      <Table border stripe columns={[{ title: 'Name', dataIndex: 'name' }, { title: 'Role', dataIndex: 'role' }]} data={[{ key: '1', name: 'Dom White', role: 'Designer' }]} pagination={false} />
    props:
      - name: columns
        type: expression
        label: Columns
      - name: data
        type: expression
        label: Data
      - name: border
        type: boolean
        label: Border
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Middle, value: middle }
      - name: stripe
        type: boolean
        label: Stripe
      - name: pagination
        type: boolean
        label: Pagination

  - label: Descriptions
    tagName: Descriptions
    category: Data
    snippet: |
      <Descriptions title="User info" column={2} border data={[{ label: 'Name', value: 'Dom White' }, { label: 'Role', value: 'Designer' }]} />
    props:
      - name: data
        type: expression
        label: Data
      - name: title
        type: string
        label: Title
      - name: column
        type: number
        label: Column
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
          - { label: Inline horizontal, value: inline-horizontal }
          - { label: Inline vertical, value: inline-vertical }
      - name: border
        type: boolean
        label: Border
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Tree
    tagName: Tree
    category: Data
    snippet: |
      <Tree treeData={[{ title: 'Root', key: '0', children: [{ title: 'Child', key: '0-0' }] }]} />
    props:
      - name: treeData
        type: expression
        label: Tree Data
      - name: checkable
        type: boolean
        label: Checkable
      - name: multiple
        type: boolean
        label: Multiple
      - name: showLine
        type: boolean
        label: Show Line
      - name: blockNode
        type: boolean
        label: Block Node

  - label: Carousel
    tagName: Carousel
    category: Data
    snippet: |
      <Carousel autoPlay style={{ width: 360, height: 160 }}>
          <div style={{ background: '#165DFF', height: 160 }} />
          <div style={{ background: '#00B42A', height: 160 }} />
        </Carousel>
    props:
      - name: children
        type: expression
        label: Slides
      - name: autoPlay
        type: boolean
        label: Auto Play
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Slide, value: slide }
          - { label: Fade, value: fade }
          - { label: Card, value: card }
      - name: indicatorType
        type: string
        label: Indicator Type
        options:
          - { label: Line, value: line }
          - { label: Dot, value: dot }
          - { label: Slider, value: slider }
          - { label: Never, value: never }

  - label: Comment
    tagName: Comment
    category: Data
    snippet: <Comment author="Dom White" content="This is a comment." datetime="1 hour ago" />
    props:
      - name: author
        type: string
        label: Author
      - name: content
        type: expression
        label: Content
      - name: datetime
        type: string
        label: Datetime
      - name: avatar
        type: expression
        label: Avatar

  - label: Statistic
    tagName: Statistic
    category: Data
    snippet: <Statistic title="Active users" value={1128} />
    props:
      - name: title
        type: string
        label: Title
      - name: value
        type: number
        label: Value
      - name: precision
        type: number
        label: Precision
      - name: prefix
        type: expression
        label: Prefix
      - name: suffix
        type: string
        label: Suffix

  - label: Calendar
    tagName: Calendar
    category: Data
    snippet: <Calendar panel />
    props:
      - name: panel
        type: boolean
        label: Panel
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Month, value: month }
          - { label: Year, value: year }

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://picsum.photos/300/180" alt="Image" width={300} preview={false} />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: preview
        type: boolean
        label: Preview

  - label: Image.Preview
    tagName: Image.Preview
    category: Data
    snippet: <Image.Preview src="https://picsum.photos/600/400" visible={false} />
    props:
      - name: src
        type: string
        label: Source
      - name: visible
        type: boolean
        label: Visible

  - label: Empty
    tagName: Empty
    category: Data
    snippet: <Empty description="No data" />
    props:
      - name: description
        type: string
        label: Description

  - label: Timeline
    tagName: Timeline
    category: Data
    snippet: |
      <Timeline>
          <Timeline.Item label="2024-01-01">Project kicked off</Timeline.Item>
          <Timeline.Item label="2024-02-01">First release</Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Items
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Alternate, value: alternate }
      - name: reverse
        type: boolean
        label: Reverse

  - label: Timeline.Item
    tagName: Timeline.Item
    category: Data
    snippet: <Timeline.Item label="2024-01-01">Event</Timeline.Item>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Content
      - name: dotColor
        type: color
        label: Dot Color

  - label: Popover
    tagName: Popover
    category: Data
    snippet: |
      <Popover title="Title" content="Popover content goes here.">
          <Button>Hover me</Button>
        </Popover>
    props:
      - name: content
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
          - { label: Focus, value: focus }
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  # ============================ Feedback ============================
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert type="info" title="Heads up" content="Details go here." />
    props:
      - name: content
        type: string
        label: Content
      - name: title
        type: string
        label: Title
      - name: type
        type: string
        label: Type
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: showIcon
        type: boolean
        label: Show Icon
      - name: closable
        type: boolean
        label: Closable
      - name: banner
        type: boolean
        label: Banner

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress percent={60} />
    props:
      - name: percent
        type: number
        label: Percent
      - name: type
        type: string
        label: Type
        options:
          - { label: Line, value: line }
          - { label: Circle, value: circle }
      - name: status
        type: string
        label: Status
        options:
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Normal, value: normal }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: showText
        type: boolean
        label: Show Text
      - name: steps
        type: number
        label: Steps

  - label: Spin
    tagName: Spin
    category: Feedback
    snippet: <Spin loading />
    props:
      - name: loading
        type: boolean
        label: Loading
      - name: size
        type: number
        label: Size
      - name: tip
        type: string
        label: Tip
      - name: dot
        type: boolean
        label: Dot

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton animation />
    props:
      - name: animation
        type: boolean
        label: Animation
      - name: loading
        type: boolean
        label: Loading
      - name: text
        type: expression
        label: Text
      - name: image
        type: expression
        label: Image

  - label: Result
    tagName: Result
    category: Feedback
    snippet: <Result status="success" title="Operation successful" subTitle="Your changes have been saved." />
    props:
      - name: status
        type: string
        label: Status
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: "403", value: 403 }
          - { label: "404", value: 404 }
          - { label: "500", value: 500 }
      - name: title
        type: string
        label: Title
      - name: subTitle
        type: string
        label: Subtitle

  - label: Modal
    tagName: Modal
    category: Feedback
    snippet: |
      <Modal title="Modal title" visible footer={null}>
          Modal content goes here.
        </Modal>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: visible
        type: boolean
        label: Visible
      - name: simple
        type: boolean
        label: Simple
      - name: alignCenter
        type: boolean
        label: Align Center

  - label: Drawer
    tagName: Drawer
    category: Feedback
    snippet: |
      <Drawer title="Drawer title" visible placement="right" footer={null}>
          Drawer content goes here.
        </Drawer>
    props:
      - name: title
        type: string
        label: Title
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
      - name: width
        type: number
        label: Width

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip content="Tooltip text">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: content
        type: string
        label: Content
      - name: children
        type: expression
        label: Trigger
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
          - { label: Focus, value: focus }

  # ============================ Navigation ============================
  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu mode="horizontal" defaultSelectedKeys={['1']}>
          <Menu.Item key="1">Home</Menu.Item>
          <Menu.Item key="2">Features</Menu.Item>
          <Menu.SubMenu key="3" title="More">
            <Menu.Item key="3-1">Docs</Menu.Item>
          </Menu.SubMenu>
        </Menu>
    props:
      - name: children
        type: expression
        label: Items
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
          - { label: Pop, value: pop }
      - name: theme
        type: string
        label: Theme
        options:
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: collapse
        type: boolean
        label: Collapse

  - label: Menu.Item
    tagName: Menu.Item
    category: Navigation
    snippet: <Menu.Item key="1">Menu item</Menu.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: key
        type: string
        label: Key
      - name: disabled
        type: boolean
        label: Disabled

  - label: Menu.SubMenu
    tagName: Menu.SubMenu
    category: Navigation
    snippet: |
      <Menu.SubMenu key="sub" title="Submenu">
          <Menu.Item key="sub-1">Child item</Menu.Item>
        </Menu.SubMenu>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Items
      - name: key
        type: string
        label: Key

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <Breadcrumb.Item>Home</Breadcrumb.Item>
          <Breadcrumb.Item>Channel</Breadcrumb.Item>
          <Breadcrumb.Item>News</Breadcrumb.Item>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Items
      - name: separator
        type: string
        label: Separator
      - name: maxCount
        type: number
        label: Max Count

  - label: Breadcrumb.Item
    tagName: Breadcrumb.Item
    category: Navigation
    snippet: <Breadcrumb.Item href="#">Page</Breadcrumb.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href

  - label: Dropdown
    tagName: Dropdown
    category: Navigation
    snippet: |
      <Dropdown droplist={<Menu><Menu.Item key="1">Item one</Menu.Item><Menu.Item key="2">Item two</Menu.Item></Menu>}>
          <Button>Open menu</Button>
        </Dropdown>
    props:
      - name: droplist
        type: expression
        label: Droplist
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
          - { label: Focus, value: focus }
          - { label: Context menu, value: contextMenu }
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Top left, value: tl }
          - { label: Top right, value: tr }
          - { label: Bottom left, value: bl }
          - { label: Bottom right, value: br }

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination total={120} pageSize={10} current={1} />
    props:
      - name: total
        type: number
        label: Total
      - name: pageSize
        type: number
        label: Page Size
      - name: current
        type: number
        label: Current
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: simple
        type: boolean
        label: Simple

  - label: Steps
    tagName: Steps
    category: Navigation
    snippet: |
      <Steps current={1}>
          <Steps.Step title="Personal" description="Step one" />
          <Steps.Step title="Account" description="Step two" />
          <Steps.Step title="Confirm" description="Step three" />
        </Steps>
    props:
      - name: children
        type: expression
        label: Steps
      - name: current
        type: number
        label: Current
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Arrow, value: arrow }
          - { label: Dot, value: dot }
          - { label: Navigation, value: navigation }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Default, value: default }

  - label: Steps.Step
    tagName: Steps.Step
    category: Navigation
    snippet: <Steps.Step title="Step" description="Description" />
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
          - { label: Wait, value: wait }
          - { label: Process, value: process }
          - { label: Finish, value: finish }
          - { label: Error, value: error }

  - label: Affix
    tagName: Affix
    category: Navigation
    snippet: |
      <Affix offsetTop={0}>
          <Button>Affixed button</Button>
        </Affix>
    props:
      - name: children
        type: expression
        label: Content
      - name: offsetTop
        type: number
        label: Offset Top
      - name: offsetBottom
        type: number
        label: Offset Bottom

  - label: Anchor
    tagName: Anchor
    category: Navigation
    snippet: |
      <Anchor affix={false}>
          <Anchor.Link href="#section-1" title="Section 1" />
          <Anchor.Link href="#section-2" title="Section 2" />
        </Anchor>
    props:
      - name: children
        type: expression
        label: Links
      - name: affix
        type: boolean
        label: Affix
      - name: boundary
        type: string
        label: Boundary
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: BackTop
    tagName: BackTop
    category: Navigation
    snippet: <BackTop visibleHeight={100} />
    props:
      - name: visibleHeight
        type: number
        label: Visible Height

  - label: PageHeader
    tagName: PageHeader
    category: Navigation
    snippet: <PageHeader title="Page title" subTitle="A short subtitle" />
    props:
      - name: title
        type: string
        label: Title
      - name: subTitle
        type: string
        label: Subtitle
      - name: breadcrumb
        type: expression
        label: Breadcrumb
      - name: backIcon
        type: icon
        iconSource: Icons
        iconNames: [IconLeft, IconArrowLeft]
        label: Back Icon

  - label: Trigger
    tagName: Trigger
    category: Navigation
    snippet: |
      <Trigger popup={() => <div className="arco-card" style={{ padding: 12 }}>Popup content</div>} trigger="click">
          <Button>Trigger</Button>
        </Trigger>
    props:
      - name: children
        type: expression
        label: Target
      - name: popup
        type: expression
        label: Popup
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
          - { label: Focus, value: focus }
          - { label: Context menu, value: contextMenu }
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
`;
