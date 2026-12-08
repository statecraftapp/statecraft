export const REACT_BOOTSTRAP_YAML = `name: React Bootstrap
# Familiar Bootstrap 5 components, rebuilt as React with no jQuery
# dependency. All styling comes from the Bootstrap CSS file pulled from
# jsDelivr — we don't need a theme provider.
source:
  npm: "react-bootstrap"
  version: "2.10.6"

scope:
  - Button
  - ButtonGroup
  - ToggleButton
  - CloseButton
  - Form
  - InputGroup
  - FloatingLabel
  - Container
  - Row
  - Col
  - Stack
  - Navbar
  - Nav
  - NavDropdown
  - Breadcrumb
  - Pagination
  - Tabs
  - Tab
  - Card
  - Badge
  - ListGroup
  - Table
  - Accordion
  - Figure
  - Image
  - Alert
  - Spinner
  - ProgressBar
  - Toast
  - Placeholder
  - Modal
  - Offcanvas
  - Dropdown
  - Tooltip
  - Popover

scopeNamespace: Bootstrap

stylesheets:
  - "https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css"

tokens:
  colors:
    primary: "#0d6efd"
    secondary: "#6c757d"
    success: "#198754"
    danger: "#dc3545"
    warning: "#ffc107"
    info: "#0dcaf0"
    light: "#f8f9fa"
    dark: "#212529"

components:
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button variant="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
          - { label: Link, value: link }
          - { label: Outline primary, value: outline-primary }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled
      - name: active
        type: boolean
        label: Active
      - name: type
        type: string
        label: Type
        options:
          - { label: Button, value: button }
          - { label: Submit, value: submit }
          - { label: Reset, value: reset }

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button variant="primary">Left</Button>
          <Button variant="primary">Middle</Button>
          <Button variant="primary">Right</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: vertical
        type: boolean
        label: Vertical

  - label: ToggleButton
    tagName: ToggleButton
    category: Buttons
    snippet: <ToggleButton id="toggle-1" type="checkbox" value="1" variant="outline-primary">Toggle</ToggleButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: id
        type: string
        label: Id
      - name: type
        type: string
        label: Type
        options:
          - { label: Checkbox, value: checkbox }
          - { label: Radio, value: radio }
      - name: value
        type: string
        label: Value
      - name: variant
        type: string
        label: Variant
      - name: checked
        type: boolean
        label: Checked

  - label: CloseButton
    tagName: CloseButton
    category: Buttons
    snippet: <CloseButton />
    props:
      - name: disabled
        type: boolean
        label: Disabled
      - name: "aria-label"
        type: string
        label: Aria label

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form>
          <Form.Group controlId="exampleInput">
            <Form.Label>Email</Form.Label>
            <Form.Control type="email" placeholder="Enter email" />
          </Form.Group>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: validated
        type: boolean
        label: Validated
      - name: noValidate
        type: boolean
        label: No Validate

  - label: Form.Group
    tagName: Form.Group
    category: Forms
    snippet: |
      <Form.Group controlId="exampleGroup">
          <Form.Label>Label</Form.Label>
          <Form.Control type="text" placeholder="Enter value" />
        </Form.Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: controlId
        type: string
        label: Control Id
      - name: className
        type: string
        label: Class Name

  - label: Form.Label
    tagName: Form.Label
    category: Forms
    snippet: <Form.Label>Label</Form.Label>
    props:
      - name: children
        type: expression
        label: Content
      - name: column
        type: boolean
        label: Column
      - name: htmlFor
        type: string
        label: Html For

  - label: Form.Control
    tagName: Form.Control
    category: Forms
    snippet: <Form.Control type="text" placeholder="Enter text" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Email, value: email }
          - { label: Number, value: number }
          - { label: File, value: file }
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
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled
      - name: readOnly
        type: boolean
        label: Read Only
      - name: isInvalid
        type: boolean
        label: Is Invalid
      - name: isValid
        type: boolean
        label: Is Valid

  - label: Form.Check
    tagName: Form.Check
    category: Forms
    snippet: <Form.Check type="checkbox" label="Option" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Checkbox, value: checkbox }
          - { label: Radio, value: radio }
          - { label: Switch, value: switch }
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: inline
        type: boolean
        label: Inline
      - name: id
        type: string
        label: Id

  - label: Form.Select
    tagName: Form.Select
    category: Forms
    snippet: |
      <Form.Select>
          <option>Default</option>
          <option value="1">One</option>
          <option value="2">Two</option>
        </Form.Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled
      - name: value
        type: string
        label: Value
      - name: isInvalid
        type: boolean
        label: Is Invalid

  - label: Form.Text
    tagName: Form.Text
    category: Forms
    snippet: <Form.Text muted>Help text</Form.Text>
    props:
      - name: children
        type: expression
        label: Content
      - name: muted
        type: boolean
        label: Muted

  - label: Form.Range
    tagName: Form.Range
    category: Forms
    snippet: <Form.Range />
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
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputGroup
    tagName: InputGroup
    category: Forms
    snippet: |
      <InputGroup>
          <InputGroup.Text>@</InputGroup.Text>
          <Form.Control placeholder="Username" />
        </InputGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: hasValidation
        type: boolean
        label: Has Validation

  - label: InputGroup.Text
    tagName: InputGroup.Text
    category: Forms
    snippet: <InputGroup.Text>@</InputGroup.Text>
    props:
      - name: children
        type: expression
        label: Content

  - label: FloatingLabel
    tagName: FloatingLabel
    category: Forms
    snippet: |
      <FloatingLabel label="Email address" controlId="floatingEmail">
          <Form.Control type="email" placeholder="name@example.com" />
        </FloatingLabel>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: controlId
        type: string
        label: Control Id

  - label: Container
    tagName: Container
    category: Layout
    snippet: |
      <Container>
          <Row>
            <Col>Content</Col>
          </Row>
        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: fluid
        type: boolean
        label: Fluid
      - name: className
        type: string
        label: Class Name

  - label: Row
    tagName: Row
    category: Layout
    snippet: |
      <Row>
          <Col>A</Col>
          <Col>B</Col>
        </Row>
    props:
      - name: children
        type: expression
        label: Content
      - name: xs
        type: number
        label: Xs
      - name: sm
        type: number
        label: Sm
      - name: md
        type: number
        label: Md
      - name: lg
        type: number
        label: Lg

  - label: Col
    tagName: Col
    category: Layout
    snippet: <Col md={6}>Content</Col>
    props:
      - name: children
        type: expression
        label: Content
      - name: xs
        type: number
        label: Xs
      - name: sm
        type: number
        label: Sm
      - name: md
        type: number
        label: Md
      - name: lg
        type: number
        label: Lg

  - label: Stack
    tagName: Stack
    category: Layout
    snippet: |
      <Stack direction="horizontal" gap={3}>
          <div>Item 1</div>
          <div>Item 2</div>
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
        type: number
        label: Gap

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar bg="light" expand="lg">
          <Container>
            <Navbar.Brand href="#">Brand</Navbar.Brand>
          </Container>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: bg
        type: string
        label: Background
        options:
          - { label: Primary, value: primary }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: expand
        type: string
        label: Expand
        options:
          - { label: Sm, value: sm }
          - { label: Md, value: md }
          - { label: Lg, value: lg }
          - { label: Xl, value: xl }
      - name: fixed
        type: string
        label: Fixed
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: sticky
        type: string
        label: Sticky
        options:
          - { label: Top, value: top }

  - label: Navbar.Brand
    tagName: Navbar.Brand
    category: Navigation
    snippet: <Navbar.Brand href="#">Brand</Navbar.Brand>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href

  - label: Navbar.Toggle
    tagName: Navbar.Toggle
    category: Navigation
    snippet: <Navbar.Toggle aria-controls="navbar-nav" />
    props:
      - name: "aria-controls"
        type: string
        label: Aria controls

  - label: Navbar.Collapse
    tagName: Navbar.Collapse
    category: Navigation
    snippet: |
      <Navbar.Collapse id="navbar-nav">
          <Nav>
            <Nav.Link href="#">Home</Nav.Link>
          </Nav>
        </Navbar.Collapse>
    props:
      - name: children
        type: expression
        label: Content
      - name: id
        type: string
        label: Id

  - label: Nav
    tagName: Nav
    category: Navigation
    snippet: |
      <Nav variant="tabs" defaultActiveKey="/home">
          <Nav.Item>
            <Nav.Link href="/home">Home</Nav.Link>
          </Nav.Item>
        </Nav>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Tabs, value: tabs }
          - { label: Pills, value: pills }
          - { label: Underline, value: underline }
      - name: activeKey
        type: string
        label: Active Key
      - name: justify
        type: boolean
        label: Justify
      - name: fill
        type: boolean
        label: Fill

  - label: Nav.Item
    tagName: Nav.Item
    category: Navigation
    snippet: |
      <Nav.Item>
          <Nav.Link href="#">Link</Nav.Link>
        </Nav.Item>
    props:
      - name: children
        type: expression
        label: Content

  - label: Nav.Link
    tagName: Nav.Link
    category: Navigation
    snippet: <Nav.Link href="#">Link</Nav.Link>
    props:
      - name: children
        type: expression
        label: Content
      - name: eventKey
        type: string
        label: Event Key
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled
      - name: href
        type: string
        label: Href

  - label: NavDropdown
    tagName: NavDropdown
    category: Navigation
    snippet: |
      <NavDropdown title="Dropdown" id="nav-dropdown">
          <NavDropdown.Item href="#">Action</NavDropdown.Item>
          <NavDropdown.Item href="#">Another action</NavDropdown.Item>
        </NavDropdown>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: id
        type: string
        label: Id
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: NavDropdown.Item
    tagName: NavDropdown.Item
    category: Navigation
    snippet: <NavDropdown.Item href="#">Action</NavDropdown.Item>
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

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <Breadcrumb.Item href="#">Home</Breadcrumb.Item>
          <Breadcrumb.Item active>Current</Breadcrumb.Item>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumb.Item
    tagName: Breadcrumb.Item
    category: Navigation
    snippet: <Breadcrumb.Item href="#">Home</Breadcrumb.Item>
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

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: |
      <Pagination>
          <Pagination.Item active>{1}</Pagination.Item>
          <Pagination.Item>{2}</Pagination.Item>
          <Pagination.Item>{3}</Pagination.Item>
        </Pagination>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }

  - label: Pagination.Item
    tagName: Pagination.Item
    category: Navigation
    snippet: <Pagination.Item active>{1}</Pagination.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs defaultActiveKey="home" id="example-tabs">
          <Tab eventKey="home" title="Home">Home content</Tab>
          <Tab eventKey="profile" title="Profile">Profile content</Tab>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultActiveKey
        type: string
        label: Default Active Key
      - name: id
        type: string
        label: Id
      - name: fill
        type: boolean
        label: Fill
      - name: justify
        type: boolean
        label: Justify

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab eventKey="home" title="Home">Home content</Tab>
    props:
      - name: children
        type: expression
        label: Content
      - name: eventKey
        type: string
        label: Event Key
      - name: title
        type: string
        label: Title
      - name: disabled
        type: boolean
        label: Disabled

  - label: Card
    tagName: Card
    category: Data display
    snippet: |
      <Card>
          <Card.Body>
            <Card.Title>Card title</Card.Title>
            <Card.Text>Card body text.</Card.Text>
          </Card.Body>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: bg
        type: string
        label: Background
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: text
        type: string
        label: Text
        options:
          - { label: White, value: white }
          - { label: Dark, value: dark }
      - name: border
        type: string
        label: Border

  - label: Card.Body
    tagName: Card.Body
    category: Data display
    snippet: |
      <Card.Body>
          <Card.Title>Title</Card.Title>
          <Card.Text>Body text.</Card.Text>
        </Card.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Title
    tagName: Card.Title
    category: Data display
    snippet: <Card.Title>Card Title</Card.Title>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Text
    tagName: Card.Text
    category: Data display
    snippet: <Card.Text>Card text content.</Card.Text>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Header
    tagName: Card.Header
    category: Data display
    snippet: <Card.Header>Featured</Card.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Footer
    tagName: Card.Footer
    category: Data display
    snippet: <Card.Footer>Footer text</Card.Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Card.Img
    tagName: Card.Img
    category: Data display
    snippet: <Card.Img variant="top" src="https://via.placeholder.com/300x150" />
    props:
      - name: src
        type: string
        label: Src
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: alt
        type: string
        label: Alt

  - label: Badge
    tagName: Badge
    category: Data display
    snippet: <Badge bg="primary">New</Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: bg
        type: string
        label: Background
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: pill
        type: boolean
        label: Pill
      - name: text
        type: string
        label: Text
        options:
          - { label: Dark, value: dark }

  - label: ListGroup
    tagName: ListGroup
    category: Data display
    snippet: |
      <ListGroup>
          <ListGroup.Item>Item A</ListGroup.Item>
          <ListGroup.Item>Item B</ListGroup.Item>
        </ListGroup>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flush, value: flush }
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: numbered
        type: boolean
        label: Numbered

  - label: ListGroup.Item
    tagName: ListGroup.Item
    category: Data display
    snippet: <ListGroup.Item>Item</ListGroup.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
      - name: action
        type: boolean
        label: Action
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled

  - label: Table
    tagName: Table
    category: Data display
    snippet: |
      <Table striped bordered hover>
          <thead>
            <tr><th>#</th><th>Name</th></tr>
          </thead>
          <tbody>
            <tr><td>1</td><td>Alice</td></tr>
          </tbody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: striped
        type: boolean
        label: Striped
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
          - { label: Small, value: sm }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Dark, value: dark }
      - name: responsive
        type: boolean
        label: Responsive

  - label: Accordion
    tagName: Accordion
    category: Data display
    snippet: |
      <Accordion defaultActiveKey="0">
          <Accordion.Item eventKey="0">
            <Accordion.Header>Item One</Accordion.Header>
            <Accordion.Body>Content for item one.</Accordion.Body>
          </Accordion.Item>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultActiveKey
        type: string
        label: Default Active Key
      - name: flush
        type: boolean
        label: Flush
      - name: alwaysOpen
        type: boolean
        label: Always Open

  - label: Accordion.Item
    tagName: Accordion.Item
    category: Data display
    snippet: |
      <Accordion.Item eventKey="0">
          <Accordion.Header>Item</Accordion.Header>
          <Accordion.Body>Content</Accordion.Body>
        </Accordion.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: eventKey
        type: string
        label: Event Key

  - label: Accordion.Header
    tagName: Accordion.Header
    category: Data display
    snippet: <Accordion.Header>Section Title</Accordion.Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Accordion.Body
    tagName: Accordion.Body
    category: Data display
    snippet: <Accordion.Body>Accordion body content.</Accordion.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Figure
    tagName: Figure
    category: Data display
    snippet: |
      <Figure>
          <Figure.Image src="https://via.placeholder.com/300x200" alt="Example" />
          <Figure.Caption>A caption for the image.</Figure.Caption>
        </Figure>
    props:
      - name: children
        type: expression
        label: Content

  - label: Image
    tagName: Image
    category: Data display
    snippet: <Image src="https://via.placeholder.com/200x150" fluid alt="Example" />
    props:
      - name: src
        type: string
        label: Src
      - name: rounded
        type: boolean
        label: Rounded
      - name: roundedCircle
        type: boolean
        label: Rounded Circle
      - name: thumbnail
        type: boolean
        label: Thumbnail
      - name: fluid
        type: boolean
        label: Fluid
      - name: alt
        type: string
        label: Alt

  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert variant="info">An info alert</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: dismissible
        type: boolean
        label: Dismissible
      - name: show
        type: boolean
        label: Show

  - label: Alert.Heading
    tagName: Alert.Heading
    category: Feedback
    snippet: <Alert.Heading>Alert heading</Alert.Heading>
    props:
      - name: children
        type: expression
        label: Content

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner animation="border" />
    props:
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Border, value: border }
          - { label: Grow, value: grow }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar now={60} label="60%" />
    props:
      - name: now
        type: number
        label: Now
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: striped
        type: boolean
        label: Striped
      - name: animated
        type: boolean
        label: Animated

  - label: Toast
    tagName: Toast
    category: Feedback
    snippet: |
      <Toast show>
          <Toast.Header>
            <strong className="me-auto">Title</strong>
          </Toast.Header>
          <Toast.Body>Toast message body.</Toast.Body>
        </Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: bg
        type: string
        label: Background
        options:
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }

  - label: Toast.Header
    tagName: Toast.Header
    category: Feedback
    snippet: |
      <Toast.Header>
          <strong className="me-auto">Title</strong>
        </Toast.Header>
    props:
      - name: children
        type: expression
        label: Content
      - name: closeButton
        type: boolean
        label: Close Button

  - label: Toast.Body
    tagName: Toast.Body
    category: Feedback
    snippet: <Toast.Body>Toast body content.</Toast.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Placeholder
    tagName: Placeholder
    category: Feedback
    snippet: <Placeholder xs={6} />
    props:
      - name: xs
        type: number
        label: Xs
      - name: bg
        type: string
        label: Background
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Glow, value: glow }
          - { label: Wave, value: wave }
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: lg }
          - { label: Small, value: sm }

  - label: Modal
    tagName: Modal
    category: Overlays
    snippet: |
      <Modal show>
          <Modal.Header closeButton>
            <Modal.Title>Modal title</Modal.Title>
          </Modal.Header>
          <Modal.Body>Modal body text.</Modal.Body>
          <Modal.Footer>
            <Button variant="secondary">Close</Button>
            <Button variant="primary">Save changes</Button>
          </Modal.Footer>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
          - { label: Extra large, value: xl }
      - name: centered
        type: boolean
        label: Centered
      - name: fullscreen
        type: boolean
        label: Fullscreen
      - name: backdrop
        type: string
        label: Backdrop
        options:
          - { label: Static, value: static }

  - label: Modal.Header
    tagName: Modal.Header
    category: Overlays
    snippet: |
      <Modal.Header closeButton>
          <Modal.Title>Title</Modal.Title>
        </Modal.Header>
    props:
      - name: children
        type: expression
        label: Content
      - name: closeButton
        type: boolean
        label: Close Button

  - label: Modal.Title
    tagName: Modal.Title
    category: Overlays
    snippet: <Modal.Title>Modal Title</Modal.Title>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Body
    tagName: Modal.Body
    category: Overlays
    snippet: <Modal.Body>Modal body content.</Modal.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal.Footer
    tagName: Modal.Footer
    category: Overlays
    snippet: |
      <Modal.Footer>
          <Button variant="secondary">Close</Button>
        </Modal.Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Offcanvas
    tagName: Offcanvas
    category: Overlays
    snippet: |
      <Offcanvas show placement="start">
          <Offcanvas.Header closeButton>
            <Offcanvas.Title>Offcanvas title</Offcanvas.Title>
          </Offcanvas.Header>
          <Offcanvas.Body>Offcanvas body content.</Offcanvas.Body>
        </Offcanvas>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: scroll
        type: boolean
        label: Scroll
      - name: backdrop
        type: boolean
        label: Backdrop

  - label: Offcanvas.Header
    tagName: Offcanvas.Header
    category: Overlays
    snippet: |
      <Offcanvas.Header closeButton>
          <Offcanvas.Title>Title</Offcanvas.Title>
        </Offcanvas.Header>
    props:
      - name: children
        type: expression
        label: Content
      - name: closeButton
        type: boolean
        label: Close Button

  - label: Offcanvas.Body
    tagName: Offcanvas.Body
    category: Overlays
    snippet: <Offcanvas.Body>Offcanvas body content.</Offcanvas.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Dropdown
    tagName: Dropdown
    category: Overlays
    snippet: |
      <Dropdown show>
          <Dropdown.Toggle variant="primary" id="dropdown-basic">
            Dropdown
          </Dropdown.Toggle>
          <Dropdown.Menu>
            <Dropdown.Item href="#">Action</Dropdown.Item>
            <Dropdown.Item href="#">Another action</Dropdown.Item>
          </Dropdown.Menu>
        </Dropdown>
    props:
      - name: children
        type: expression
        label: Content
      - name: drop
        type: string
        label: Drop
        options:
          - { label: Up, value: up }
          - { label: Down, value: down }
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: Dropdown.Toggle
    tagName: Dropdown.Toggle
    category: Overlays
    snippet: <Dropdown.Toggle variant="primary" id="dropdown-toggle">Dropdown</Dropdown.Toggle>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: id
        type: string
        label: Id

  - label: Dropdown.Menu
    tagName: Dropdown.Menu
    category: Overlays
    snippet: |
      <Dropdown.Menu>
          <Dropdown.Item href="#">Action</Dropdown.Item>
          <Dropdown.Item href="#">Another action</Dropdown.Item>
        </Dropdown.Menu>
    props:
      - name: children
        type: expression
        label: Content

  - label: Dropdown.Item
    tagName: Dropdown.Item
    category: Overlays
    snippet: <Dropdown.Item href="#">Action</Dropdown.Item>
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
      - name: disabled
        type: boolean
        label: Disabled

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    snippet: <Tooltip id="tooltip-example">Tooltip text</Tooltip>
    props:
      - name: children
        type: expression
        label: Content
      - name: id
        type: string
        label: Id

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover id="popover-example">
          <Popover.Header as="h3">Popover title</Popover.Header>
          <Popover.Body>Popover body content.</Popover.Body>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: id
        type: string
        label: Id
`;
