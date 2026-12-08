export const BULMA_REACT_YAML = `name: Bulma
# React bindings for Bulma. Bulma CSS is loaded from the official CDN.
source:
  npm: "react-bulma-components"
  version: "4.1.0"

scope:
  - Button
  - Form
  - Card
  - Notification
  - Tag
  - Navbar
  - Hero
  - Container
  - Columns
  - Section
  - Level
  - Menu
  - Panel
  - Box
  - Heading
  - Content
  - Image
  - Modal
  - Breadcrumb
  - Dropdown
  - Message
  - Pagination
  - Progress
  - Table
  - Tabs
  - Tile
  - Media
  - Footer
  - Block
  - Icon

scopeNamespace: Bulma

stylesheets:
  - "https://cdn.jsdelivr.net/npm/bulma@1.0.3/css/bulma.min.css"

tokens:
  colors:
    Primary: "#00d1b2"
    Info: "#3e8ed0"
    Success: "#48c78e"
    Warning: "#ffe08a"
    Danger: "#f14668"

components:
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button color="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Link, value: link }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Normal, value: normal }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: outlined
        type: boolean
        label: Outlined
      - name: rounded
        type: boolean
        label: Rounded
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: fullwidth
        type: boolean
        label: Full Width

  - label: Button.Group
    tagName: Button.Group
    category: Buttons
    snippet: |
      <Button.Group>
          <Button color="primary">One</Button>
          <Button color="info">Two</Button>
        </Button.Group>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: hasAddons
        type: boolean
        label: Has Addons
      - name: align
        type: string
        label: Align
        options:
          - { label: Right, value: right }
          - { label: Center, value: center }

  - label: Box
    tagName: Box
    category: Elements
    snippet: |
      <Box>
          Box content
        </Box>
    props:
      - name: children
        type: expression
        label: Content

  - label: Content
    tagName: Content
    category: Elements
    snippet: <Content>Content text</Content>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Heading
    tagName: Heading
    category: Elements
    snippet: <Heading>Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
      - name: subtitle
        type: boolean
        label: Subtitle
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Light, value: light }
          - { label: Normal, value: normal }
          - { label: Semibold, value: semibold }
          - { label: Bold, value: bold }
      - name: textColor
        type: string
        label: Text Color

  - label: Icon
    tagName: Icon
    category: Elements
    snippet: |
      <Icon align="left">
          <span>i</span>
        </Icon>
    props:
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: color
        type: string
        label: Color

  - label: Image
    tagName: Image
    category: Elements
    snippet: <Image src="https://bulma.io/assets/images/placeholders/128x128.png" size="128x128" alt="placeholder" />
    props:
      - name: src
        type: string
        label: Src
      - name: size
        type: string
        label: Size
        options:
          - { label: 16x16, value: "16x16" }
          - { label: 32x32, value: "32x32" }
          - { label: 64x64, value: "64x64" }
          - { label: 128x128, value: "128x128" }
          - { label: Square, value: square }
      - name: rounded
        type: boolean
        label: Rounded
      - name: alt
        type: string
        label: Alt

  - label: Notification
    tagName: Notification
    category: Elements
    snippet: <Notification color="info">Notice</Notification>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: light
        type: boolean
        label: Light

  - label: Tag
    tagName: Tag
    category: Elements
    snippet: <Tag color="primary">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Black, value: black }
          - { label: Light, value: light }
      - name: size
        type: string
        label: Size
        options:
          - { label: Normal, value: normal }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: rounded
        type: boolean
        label: Rounded

  - label: Tag.Group
    tagName: Tag.Group
    category: Elements
    snippet: |
      <Tag.Group>
          <Tag color="primary">One</Tag>
          <Tag color="info">Two</Tag>
        </Tag.Group>
    props:
      - name: children
        type: expression
        label: Tags
      - name: gapless
        type: boolean
        label: Gapless
      - name: hasAddons
        type: boolean
        label: Has Addons

  - label: Table
    tagName: Table
    category: Elements
    snippet: |
      <Table>
          <thead><tr><th>Name</th><th>Value</th></tr></thead>
          <tbody><tr><td>Row 1</td><td>A</td></tr></tbody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: bordered
        type: boolean
        label: Bordered
      - name: striped
        type: boolean
        label: Striped
      - name: narrow
        type: boolean
        label: Narrow
      - name: hoverable
        type: boolean
        label: Hoverable
      - name: fullwidth
        type: boolean
        label: Full Width

  - label: Block
    tagName: Block
    category: Elements
    snippet: <Block>Block content</Block>
    props:
      - name: children
        type: expression
        label: Content

  - label: Form.Input
    tagName: Form.Input
    category: Forms
    snippet: <Form.Input placeholder="Enter value" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Email, value: email }
          - { label: Number, value: number }
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled
      - name: readOnly
        type: boolean
        label: Read Only
      - name: rounded
        type: boolean
        label: Rounded

  - label: Form.Textarea
    tagName: Form.Textarea
    category: Forms
    snippet: <Form.Textarea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: rows
        type: number
        label: Rows
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form.Select
    tagName: Form.Select
    category: Forms
    snippet: |
      <Form.Select>
          <option>A</option>
          <option>B</option>
        </Form.Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form.Checkbox
    tagName: Form.Checkbox
    category: Forms
    snippet: <Form.Checkbox>Option</Form.Checkbox>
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

  - label: Form.Radio
    tagName: Form.Radio
    category: Forms
    snippet: <Form.Radio name="group">Option</Form.Radio>
    props:
      - name: children
        type: expression
        label: Label
      - name: name
        type: string
        label: Name
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form.Field
    tagName: Form.Field
    category: Forms
    snippet: |
      <Form.Field>
          <Form.Label>Label</Form.Label>
          <Form.Control>
            <Form.Input placeholder="Value" />
          </Form.Control>
        </Form.Field>
    props:
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Group, value: group }
          - { label: Addons, value: addons }
      - name: align
        type: string
        label: Align
        options:
          - { label: Centered, value: centered }
          - { label: Right, value: right }
      - name: horizontal
        type: boolean
        label: Horizontal

  - label: Form.Label
    tagName: Form.Label
    category: Forms
    snippet: <Form.Label>Label</Form.Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Form.Control
    tagName: Form.Control
    category: Forms
    snippet: |
      <Form.Control>
          <Form.Input placeholder="Value" />
        </Form.Control>
    props:
      - name: children
        type: expression
        label: Content
      - name: iconLeft
        type: boolean
        label: Icon Left
      - name: iconRight
        type: boolean
        label: Icon Right
      - name: loading
        type: boolean
        label: Loading
      - name: expanded
        type: boolean
        label: Expanded

  - label: Form.Help
    tagName: Form.Help
    category: Forms
    snippet: <Form.Help color="danger">This field is required</Form.Help>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }

  - label: Form.InputFile
    tagName: Form.InputFile
    category: Forms
    snippet: <Form.InputFile label="Choose file..." />
    props:
      - name: color
        type: string
        label: Color
      - name: label
        type: string
        label: Label
      - name: boxed
        type: boolean
        label: Boxed
      - name: filename
        type: string
        label: Filename

  - label: Card
    tagName: Card
    category: Components
    snippet: |
      <Card>
          <Card.Content>Card content</Card.Content>
        </Card>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Header
    tagName: Card.Header
    category: Components
    snippet: |
      <Card.Header>
          <Card.Header.Title>Title</Card.Header.Title>
        </Card.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Header.Title
    tagName: Card.Header.Title
    category: Components
    snippet: <Card.Header.Title>Card Title</Card.Header.Title>
    props:
      - name: children
        type: expression
        label: Text

  - label: Card.Content
    tagName: Card.Content
    category: Components
    snippet: <Card.Content>Card body content</Card.Content>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Footer
    tagName: Card.Footer
    category: Components
    snippet: |
      <Card.Footer>
          <Card.Footer.Item>Item</Card.Footer.Item>
        </Card.Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Footer.Item
    tagName: Card.Footer.Item
    category: Components
    snippet: <Card.Footer.Item>Footer item</Card.Footer.Item>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Image
    tagName: Card.Image
    category: Components
    snippet: <Card.Image src="https://bulma.io/assets/images/placeholders/1280x960.png" size="4by3" alt="card image" />
    props:
      - name: src
        type: string
        label: Src
      - name: size
        type: string
        label: Size
        options:
          - { label: 4by3, value: "4by3" }
          - { label: 16by9, value: "16by9" }
      - name: alt
        type: string
        label: Alt

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar>
          <Navbar.Brand>
            <Navbar.Item>Brand</Navbar.Item>
          </Navbar.Brand>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Dark, value: dark }
          - { label: Light, value: light }
      - name: fixed
        type: string
        label: Fixed
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: transparent
        type: boolean
        label: Transparent
      - name: active
        type: boolean
        label: Active

  - label: Navbar.Brand
    tagName: Navbar.Brand
    category: Navigation
    snippet: |
      <Navbar.Brand>
          <Navbar.Item>Brand</Navbar.Item>
        </Navbar.Brand>
    props:
      - name: children
        type: expression
        label: Content

  - label: Navbar.Item
    tagName: Navbar.Item
    category: Navigation
    snippet: <Navbar.Item>Nav Item</Navbar.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: active
        type: boolean
        label: Active
      - name: dropdown
        type: boolean
        label: Dropdown

  - label: Navbar.Menu
    tagName: Navbar.Menu
    category: Navigation
    snippet: |
      <Navbar.Menu>
          <Navbar.Item>Item</Navbar.Item>
        </Navbar.Menu>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Navbar.Burger
    tagName: Navbar.Burger
    category: Navigation
    snippet: <Navbar.Burger />
    props:
      - name: onClick
        type: expression
        label: On Click

  - label: Navbar.Dropdown
    tagName: Navbar.Dropdown
    category: Navigation
    snippet: |
      <Navbar.Dropdown>
          <Navbar.Item>Item</Navbar.Item>
        </Navbar.Dropdown>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb items={[
          {label: "Home", url: "/"},
          {label: "Page", url: "/page", active: true}
        ]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: separator
        type: string
        label: Separator
        options:
          - { label: Arrow, value: arrow }
          - { label: Bullet, value: bullet }
          - { label: Dot, value: dot }
          - { label: Succeeds, value: succeeds }
      - name: align
        type: string
        label: Align
        options:
          - { label: Centered, value: centered }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Dropdown
    tagName: Dropdown
    category: Navigation
    snippet: |
      <Dropdown label="Options">
          <Dropdown.Item value="item1">Item 1</Dropdown.Item>
          <Dropdown.Item value="item2">Item 2</Dropdown.Item>
        </Dropdown>
    props:
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
      - name: hoverable
        type: boolean
        label: Hoverable
      - name: right
        type: boolean
        label: Right
      - name: up
        type: boolean
        label: Up

  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu>
          <Menu.List>
            <Menu.List.Item>Item 1</Menu.List.Item>
            <Menu.List.Item>Item 2</Menu.List.Item>
          </Menu.List>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content

  - label: Menu.List
    tagName: Menu.List
    category: Navigation
    snippet: |
      <Menu.List>
          <Menu.List.Item>Item</Menu.List.Item>
        </Menu.List>
    props:
      - name: children
        type: expression
        label: Content

  - label: Menu.List.Item
    tagName: Menu.List.Item
    category: Navigation
    snippet: <Menu.List.Item>Menu Item</Menu.List.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Message
    tagName: Message
    category: Components
    snippet: |
      <Message color="info">
          <Message.Header>Info</Message.Header>
          <Message.Body>Message content here.</Message.Body>
        </Message>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Message.Header
    tagName: Message.Header
    category: Components
    snippet: <Message.Header>Header</Message.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Message.Body
    tagName: Message.Body
    category: Components
    snippet: <Message.Body>Message body content.</Message.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal
    tagName: Modal
    category: Components
    snippet: |
      <Modal show={true} showClose={true}>
          <Modal.Card>
            <Modal.Card.Header>
              <Modal.Card.Title>Modal Title</Modal.Card.Title>
            </Modal.Card.Header>
            <Modal.Card.Body>Modal body content.</Modal.Card.Body>
            <Modal.Card.Footer>Footer</Modal.Card.Footer>
          </Modal.Card>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: showClose
        type: boolean
        label: Show Close
      - name: closeOnBlur
        type: boolean
        label: Close On Blur

  - label: Modal.Card
    tagName: Modal.Card
    category: Components
    snippet: |
      <Modal.Card>
          <Modal.Card.Header>
            <Modal.Card.Title>Title</Modal.Card.Title>
          </Modal.Card.Header>
          <Modal.Card.Body>Body</Modal.Card.Body>
          <Modal.Card.Footer>Footer</Modal.Card.Footer>
        </Modal.Card>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Card.Header
    tagName: Modal.Card.Header
    category: Components
    snippet: |
      <Modal.Card.Header>
          <Modal.Card.Title>Title</Modal.Card.Title>
        </Modal.Card.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Card.Body
    tagName: Modal.Card.Body
    category: Components
    snippet: <Modal.Card.Body>Modal body content.</Modal.Card.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Card.Footer
    tagName: Modal.Card.Footer
    category: Components
    snippet: <Modal.Card.Footer>Footer content</Modal.Card.Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Card.Title
    tagName: Modal.Card.Title
    category: Components
    snippet: <Modal.Card.Title>Modal Title</Modal.Card.Title>
    props:
      - name: children
        type: expression
        label: Text

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination current={1} total={10} />
    props:
      - name: current
        type: number
        label: Current
      - name: total
        type: number
        label: Total
      - name: align
        type: string
        label: Align
        options:
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: rounded
        type: boolean
        label: Rounded
      - name: showFirstLast
        type: boolean
        label: Show First Last

  - label: Panel
    tagName: Panel
    category: Components
    snippet: |
      <Panel>
          <Panel.Header>Panel</Panel.Header>
          <Panel.Block>Item 1</Panel.Block>
          <Panel.Block>Item 2</Panel.Block>
        </Panel>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color

  - label: Panel.Header
    tagName: Panel.Header
    category: Components
    snippet: <Panel.Header>Panel Header</Panel.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Panel.Block
    tagName: Panel.Block
    category: Components
    snippet: <Panel.Block>Panel item</Panel.Block>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Panel.Tabs
    tagName: Panel.Tabs
    category: Components
    snippet: |
      <Panel.Tabs>
          <a>All</a>
          <a className="is-active">Active</a>
        </Panel.Tabs>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tabs
    tagName: Tabs
    category: Components
    snippet: |
      <Tabs>
          <Tabs.Tab active>Tab 1</Tabs.Tab>
          <Tabs.Tab>Tab 2</Tabs.Tab>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Boxed, value: boxed }
          - { label: Toggle, value: toggle }
          - { label: Toggle Rounded, value: toggle-rounded }
      - name: align
        type: string
        label: Align
        options:
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: fullwidth
        type: boolean
        label: Full Width

  - label: Tabs.Tab
    tagName: Tabs.Tab
    category: Components
    snippet: <Tabs.Tab>Tab</Tabs.Tab>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Progress
    tagName: Progress
    category: Components
    snippet: <Progress value={50} max={100} color="primary" />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Container
    tagName: Container
    category: Layout
    snippet: |
      <Container>
          Container content
        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: breakpoint
        type: string
        label: Breakpoint
        options:
          - { label: Desktop, value: desktop }
          - { label: Widescreen, value: widescreen }
          - { label: Fullhd, value: fullhd }
      - name: fluid
        type: boolean
        label: Fluid
      - name: max
        type: boolean
        label: Max

  - label: Columns
    tagName: Columns
    category: Layout
    snippet: |
      <Columns>
          <Columns.Column>A</Columns.Column>
          <Columns.Column>B</Columns.Column>
        </Columns>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: number
        label: Gap
      - name: multiline
        type: boolean
        label: Multiline
      - name: centered
        type: boolean
        label: Centered
      - name: vCentered
        type: boolean
        label: V Centered
      - name: gapless
        type: boolean
        label: Gapless

  - label: Columns.Column
    tagName: Columns.Column
    category: Layout
    snippet: <Columns.Column>Column content</Columns.Column>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Half, value: half }
          - { label: One Third, value: one-third }
          - { label: Two Thirds, value: two-thirds }
          - { label: Full, value: full }
          - { label: One Quarter, value: one-quarter }
      - name: offset
        type: string
        label: Offset
      - name: narrow
        type: boolean
        label: Narrow

  - label: Hero
    tagName: Hero
    category: Layout
    snippet: |
      <Hero color="info">
          <Hero.Body>
            <Container>
              <Heading>Hero title</Heading>
              <Heading subtitle>Subtitle</Heading>
            </Container>
          </Hero.Body>
        </Hero>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Dark, value: dark }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Fullheight, value: fullheight }
      - name: gradient
        type: boolean
        label: Gradient

  - label: Hero.Body
    tagName: Hero.Body
    category: Layout
    snippet: <Hero.Body>Hero body content</Hero.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Hero.Header
    tagName: Hero.Header
    category: Layout
    snippet: <Hero.Header>Hero header</Hero.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Hero.Footer
    tagName: Hero.Footer
    category: Layout
    snippet: <Hero.Footer>Hero footer</Hero.Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Section
    tagName: Section
    category: Layout
    snippet: |
      <Section>
          Section content
        </Section>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Footer
    tagName: Footer
    category: Layout
    snippet: |
      <Footer>
          Footer content
        </Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Level
    tagName: Level
    category: Layout
    snippet: |
      <Level>
          <Level.Side align="left">
            <Level.Item>Left</Level.Item>
          </Level.Side>
          <Level.Side align="right">
            <Level.Item>Right</Level.Item>
          </Level.Side>
        </Level>
    props:
      - name: children
        type: expression
        label: Content
      - name: breakpoint
        type: string
        label: Breakpoint
        options:
          - { label: Mobile, value: mobile }

  - label: Level.Side
    tagName: Level.Side
    category: Layout
    snippet: |
      <Level.Side align="left">
          <Level.Item>Item</Level.Item>
        </Level.Side>
    props:
      - name: children
        type: expression
        label: Content
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Level.Item
    tagName: Level.Item
    category: Layout
    snippet: <Level.Item>Level item</Level.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Center, value: center }

  - label: Media
    tagName: Media
    category: Layout
    snippet: |
      <Media>
          <Media.Item align="left">Left</Media.Item>
          <Media.Item>Content</Media.Item>
        </Media>
    props:
      - name: children
        type: expression
        label: Content

  - label: Media.Item
    tagName: Media.Item
    category: Layout
    snippet: <Media.Item>Media item content</Media.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }

  - label: Tile
    tagName: Tile
    category: Layout
    snippet: |
      <Tile kind="ancestor">
          <Tile kind="parent">
            <Tile kind="child">Tile content</Tile>
          </Tile>
        </Tile>
    props:
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Ancestor, value: ancestor }
          - { label: Parent, value: parent }
          - { label: Child, value: child }
      - name: size
        type: number
        label: Size
      - name: vertical
        type: boolean
        label: Vertical
      - name: color
        type: string
        label: Color
`;
