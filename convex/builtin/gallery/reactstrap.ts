export const REACTSTRAP_YAML = `name: Reactstrap
# Reactstrap — Bootstrap 5 components, no jQuery. Shares the same Bootstrap
# CSS as react-bootstrap but with a different API surface (more form-focused,
# prop-heavy modals, direct classname control).
source:
  npm: "reactstrap"
  version: "9.2.3"

scope:
  - Button
  - ButtonGroup
  - ButtonToolbar
  - CloseButton
  - Input
  - FormGroup
  - Label
  - Form
  - FormText
  - FormFeedback
  - InputGroup
  - InputGroupText
  - Container
  - Row
  - Col
  - Nav
  - Navbar
  - NavbarBrand
  - NavbarToggler
  - NavItem
  - NavLink
  - Breadcrumb
  - BreadcrumbItem
  - Pagination
  - PaginationItem
  - PaginationLink
  - TabContent
  - TabPane
  - Card
  - CardBody
  - CardTitle
  - CardSubtitle
  - CardText
  - CardHeader
  - CardFooter
  - CardImg
  - CardLink
  - Badge
  - ListGroup
  - ListGroupItem
  - ListGroupItemHeading
  - ListGroupItemText
  - Table
  - Accordion
  - AccordionItem
  - AccordionHeader
  - AccordionBody
  - Alert
  - Progress
  - Spinner
  - Toast
  - ToastHeader
  - ToastBody
  - Placeholder
  - Modal
  - ModalHeader
  - ModalBody
  - ModalFooter
  - Offcanvas
  - OffcanvasHeader
  - OffcanvasBody
  - Dropdown
  - UncontrolledDropdown
  - DropdownToggle
  - DropdownMenu
  - DropdownItem
  - Tooltip
  - Popover
  - UncontrolledTooltip
  - UncontrolledAccordion
  - UncontrolledPopover
  - Collapse
  - Fade

scopeNamespace: Reactstrap

stylesheets:
  - "https://cdn.jsdelivr.net/npm/bootstrap@5.3.3/dist/css/bootstrap.min.css"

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
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
          - { label: Link, value: link }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
      - name: outline
        type: boolean
        label: Outline
      - name: disabled
        type: boolean
        label: Disabled
      - name: active
        type: boolean
        label: Active
      - name: block
        type: boolean
        label: Block

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button color="primary">Left</Button>
          <Button color="primary">Middle</Button>
          <Button color="primary">Right</Button>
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

  - label: ButtonToolbar
    tagName: ButtonToolbar
    category: Buttons
    snippet: |
      <ButtonToolbar>
          <ButtonGroup>
            <Button color="primary">1</Button>
            <Button color="primary">2</Button>
          </ButtonGroup>
        </ButtonToolbar>
    props:
      - name: children
        type: expression
        label: Content

  - label: CloseButton
    tagName: CloseButton
    category: Buttons
    snippet: <CloseButton />
    props:
      - name: disabled
        type: boolean
        label: Disabled

  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter value" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Email, value: email }
          - { label: Number, value: number }
          - { label: Select, value: select }
          - { label: Textarea, value: textarea }
          - { label: Checkbox, value: checkbox }
          - { label: Radio, value: radio }
          - { label: File, value: file }
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: bsSize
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
      - name: invalid
        type: boolean
        label: Invalid
      - name: valid
        type: boolean
        label: Valid

  - label: FormGroup
    tagName: FormGroup
    category: Forms
    snippet: |
      <FormGroup>
          <Label for="ex">Label</Label>
          <Input id="ex" placeholder="Enter value" />
        </FormGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: check
        type: boolean
        label: Check
      - name: row
        type: boolean
        label: Row
      - name: switch
        type: boolean
        label: Switch
      - name: disabled
        type: boolean
        label: Disabled

  - label: Label
    tagName: Label
    category: Forms
    snippet: <Label for="ex">Label</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: for
        type: string
        label: For
      - name: check
        type: boolean
        label: Check
      - name: sm
        type: number
        label: sm
      - name: hidden
        type: boolean
        label: Hidden

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form>
          <FormGroup>
            <Label for="email">Email</Label>
            <Input id="email" type="email" placeholder="Enter email" />
          </FormGroup>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: inline
        type: boolean
        label: Inline

  - label: FormText
    tagName: FormText
    category: Forms
    snippet: <FormText color="muted">Helpful text here.</FormText>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Muted, value: muted }

  - label: FormFeedback
    tagName: FormFeedback
    category: Forms
    snippet: <FormFeedback>Please provide a valid value.</FormFeedback>
    props:
      - name: children
        type: expression
        label: Content
      - name: valid
        type: boolean
        label: Valid
      - name: tooltip
        type: boolean
        label: Tooltip

  - label: InputGroup
    tagName: InputGroup
    category: Forms
    snippet: |
      <InputGroup>
          <InputGroupText>@</InputGroupText>
          <Input placeholder="Username" />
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

  - label: InputGroupText
    tagName: InputGroupText
    category: Forms
    snippet: <InputGroupText>@</InputGroupText>
    props:
      - name: children
        type: expression
        label: Content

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
        label: xs
      - name: sm
        type: number
        label: sm
      - name: md
        type: number
        label: md
      - name: lg
        type: number
        label: lg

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
        label: xs
      - name: sm
        type: number
        label: sm
      - name: md
        type: number
        label: md
      - name: lg
        type: number
        label: lg

  - label: Nav
    tagName: Nav
    category: Navigation
    snippet: |
      <Nav tabs>
          <NavItem>
            <NavLink active href="#">Home</NavLink>
          </NavItem>
          <NavItem>
            <NavLink href="#">About</NavLink>
          </NavItem>
        </Nav>
    props:
      - name: children
        type: expression
        label: Content
      - name: tabs
        type: boolean
        label: Tabs
      - name: pills
        type: boolean
        label: Pills
      - name: justified
        type: boolean
        label: Justified
      - name: fill
        type: boolean
        label: Fill
      - name: vertical
        type: boolean
        label: Vertical

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar color="light" light expand="md">
          <NavbarBrand href="/">Brand</NavbarBrand>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Light, value: light }
          - { label: Dark, value: dark }
          - { label: Primary, value: primary }
      - name: dark
        type: boolean
        label: Dark
      - name: light
        type: boolean
        label: Light
      - name: expand
        type: string
        label: Expand
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: fixed
        type: string
        label: Fixed
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }

  - label: NavbarBrand
    tagName: NavbarBrand
    category: Navigation
    snippet: <NavbarBrand href="/">Brand</NavbarBrand>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href

  - label: NavbarToggler
    tagName: NavbarToggler
    category: Navigation
    snippet: <NavbarToggler />
    props:
      - name: onClick
        type: expression
        label: On Click

  - label: NavItem
    tagName: NavItem
    category: Navigation
    snippet: |
      <NavItem>
          <NavLink href="#">Link</NavLink>
        </NavItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: NavLink
    tagName: NavLink
    category: Navigation
    snippet: <NavLink href="#">Link</NavLink>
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

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <BreadcrumbItem><a href="#">Home</a></BreadcrumbItem>
          <BreadcrumbItem active>Current</BreadcrumbItem>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Content

  - label: BreadcrumbItem
    tagName: BreadcrumbItem
    category: Navigation
    snippet: <BreadcrumbItem active>Page</BreadcrumbItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: |
      <Pagination>
          <PaginationItem><PaginationLink previous href="#" /></PaginationItem>
          <PaginationItem active><PaginationLink href="#">1</PaginationLink></PaginationItem>
          <PaginationItem><PaginationLink next href="#" /></PaginationItem>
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

  - label: PaginationItem
    tagName: PaginationItem
    category: Navigation
    snippet: |
      <PaginationItem>
          <PaginationLink href="#">1</PaginationLink>
        </PaginationItem>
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

  - label: PaginationLink
    tagName: PaginationLink
    category: Navigation
    snippet: <PaginationLink href="#">1</PaginationLink>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: previous
        type: boolean
        label: Previous
      - name: next
        type: boolean
        label: Next

  - label: TabContent
    tagName: TabContent
    category: Navigation
    snippet: |
      <TabContent activeTab="1">
          <TabPane tabId="1">Tab 1 content</TabPane>
          <TabPane tabId="2">Tab 2 content</TabPane>
        </TabContent>
    props:
      - name: children
        type: expression
        label: Content
      - name: activeTab
        type: string
        label: Active Tab

  - label: TabPane
    tagName: TabPane
    category: Navigation
    snippet: <TabPane tabId="1">Tab content</TabPane>
    props:
      - name: children
        type: expression
        label: Content
      - name: tabId
        type: string
        label: Tab ID

  - label: Card
    tagName: Card
    category: Data display
    snippet: |
      <Card>
          <CardBody>
            <CardTitle tag="h5">Card title</CardTitle>
            <CardText>Card body content.</CardText>
          </CardBody>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: outline
        type: boolean
        label: Outline
      - name: inverse
        type: boolean
        label: Inverse

  - label: CardBody
    tagName: CardBody
    category: Data display
    snippet: |
      <CardBody>
          <CardTitle>Title</CardTitle>
          <CardText>Content here.</CardText>
        </CardBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardTitle
    tagName: CardTitle
    category: Data display
    snippet: <CardTitle tag="h5">Card Title</CardTitle>
    props:
      - name: children
        type: expression
        label: Content
      - name: tag
        type: string
        label: Tag

  - label: CardSubtitle
    tagName: CardSubtitle
    category: Data display
    snippet: <CardSubtitle tag="h6">Card Subtitle</CardSubtitle>
    props:
      - name: children
        type: expression
        label: Content
      - name: tag
        type: string
        label: Tag

  - label: CardText
    tagName: CardText
    category: Data display
    snippet: <CardText>Card body text.</CardText>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardHeader
    tagName: CardHeader
    category: Data display
    snippet: <CardHeader>Card Header</CardHeader>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardFooter
    tagName: CardFooter
    category: Data display
    snippet: <CardFooter>Card Footer</CardFooter>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardImg
    tagName: CardImg
    category: Data display
    snippet: <CardImg top src="https://via.placeholder.com/150" alt="Card image" />
    props:
      - name: src
        type: string
        label: Src
      - name: top
        type: boolean
        label: Top
      - name: bottom
        type: boolean
        label: Bottom
      - name: alt
        type: string
        label: Alt

  - label: CardLink
    tagName: CardLink
    category: Data display
    snippet: <CardLink href="#">Card Link</CardLink>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href

  - label: Badge
    tagName: Badge
    category: Data display
    snippet: <Badge color="primary">New</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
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

  - label: ListGroup
    tagName: ListGroup
    category: Data display
    snippet: |
      <ListGroup>
          <ListGroupItem>Item A</ListGroupItem>
          <ListGroupItem>Item B</ListGroupItem>
          <ListGroupItem>Item C</ListGroupItem>
        </ListGroup>
    props:
      - name: children
        type: expression
        label: Items
      - name: flush
        type: boolean
        label: Flush
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: numbered
        type: boolean
        label: Numbered

  - label: ListGroupItem
    tagName: ListGroupItem
    category: Data display
    snippet: <ListGroupItem>List item</ListGroupItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled
      - name: action
        type: boolean
        label: Action
      - name: tag
        type: string
        label: Tag

  - label: ListGroupItemHeading
    tagName: ListGroupItemHeading
    category: Data display
    snippet: <ListGroupItemHeading>Heading</ListGroupItemHeading>
    props:
      - name: children
        type: expression
        label: Content

  - label: ListGroupItemText
    tagName: ListGroupItemText
    category: Data display
    snippet: <ListGroupItemText>Item text content.</ListGroupItemText>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table
    tagName: Table
    category: Data display
    snippet: |
      <Table striped>
          <thead><tr><th>Name</th><th>Value</th></tr></thead>
          <tbody>
            <tr><td>Alpha</td><td>1</td></tr>
            <tr><td>Beta</td><td>2</td></tr>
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
      - name: dark
        type: boolean
        label: Dark
      - name: responsive
        type: boolean
        label: Responsive

  - label: Accordion
    tagName: Accordion
    category: Data display
    snippet: |
      <UncontrolledAccordion>
          <AccordionItem>
            <AccordionHeader targetId="1">Section One</AccordionHeader>
            <AccordionBody accordionId="1">Content for section one.</AccordionBody>
          </AccordionItem>
          <AccordionItem>
            <AccordionHeader targetId="2">Section Two</AccordionHeader>
            <AccordionBody accordionId="2">Content for section two.</AccordionBody>
          </AccordionItem>
        </UncontrolledAccordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: string
        label: Open
      - name: flush
        type: boolean
        label: Flush

  - label: AccordionItem
    tagName: AccordionItem
    category: Data display
    snippet: |
      <AccordionItem>
          <AccordionHeader targetId="1">Section</AccordionHeader>
          <AccordionBody accordionId="1">Content here.</AccordionBody>
        </AccordionItem>
    props:
      - name: children
        type: expression
        label: Content

  - label: AccordionHeader
    tagName: AccordionHeader
    category: Data display
    snippet: <AccordionHeader targetId="1">Section Title</AccordionHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: targetId
        type: string
        label: Target ID

  - label: AccordionBody
    tagName: AccordionBody
    category: Data display
    snippet: <AccordionBody accordionId="1">Accordion content.</AccordionBody>
    props:
      - name: children
        type: expression
        label: Content
      - name: accordionId
        type: string
        label: Accordion ID

  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert color="info" isOpen>An info alert</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: isOpen
        type: boolean
        label: Is Open
      - name: fade
        type: boolean
        label: Fade

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress value={60} />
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
      - name: bar
        type: boolean
        label: Bar

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner color="primary" />
    props:
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
      - name: type
        type: string
        label: Type
        options:
          - { label: Border, value: border }
          - { label: Grow, value: grow }

  - label: Toast
    tagName: Toast
    category: Feedback
    snippet: |
      <Toast isOpen>
          <ToastHeader>Header</ToastHeader>
          <ToastBody>Toast message body.</ToastBody>
        </Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Is Open

  - label: ToastHeader
    tagName: ToastHeader
    category: Feedback
    snippet: <ToastHeader>Toast Header</ToastHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: icon
        type: string
        label: Icon

  - label: ToastBody
    tagName: ToastBody
    category: Feedback
    snippet: <ToastBody>Toast body content.</ToastBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: Placeholder
    tagName: Placeholder
    category: Feedback
    snippet: <Placeholder animation="glow" xs={12} />
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Glow, value: glow }
          - { label: Wave, value: wave }
      - name: xs
        type: number
        label: xs

  - label: Modal
    tagName: Modal
    category: Overlays
    snippet: |
      <Modal isOpen>
          <ModalHeader>Modal Title</ModalHeader>
          <ModalBody>Modal body content goes here.</ModalBody>
          <ModalFooter>
            <Button color="primary">OK</Button>
          </ModalFooter>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Is Open
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
          - { label: X-Large, value: xl }
      - name: centered
        type: boolean
        label: Centered
      - name: fullscreen
        type: string
        label: Fullscreen
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: backdrop
        type: boolean
        label: Backdrop

  - label: ModalHeader
    tagName: ModalHeader
    category: Overlays
    snippet: <ModalHeader>Modal Title</ModalHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: toggle
        type: expression
        label: Toggle

  - label: ModalBody
    tagName: ModalBody
    category: Overlays
    snippet: <ModalBody>Modal body content.</ModalBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: ModalFooter
    tagName: ModalFooter
    category: Overlays
    snippet: |
      <ModalFooter>
          <Button color="primary">Confirm</Button>
          <Button color="secondary">Cancel</Button>
        </ModalFooter>
    props:
      - name: children
        type: expression
        label: Content

  - label: Offcanvas
    tagName: Offcanvas
    category: Overlays
    snippet: |
      <Offcanvas isOpen direction="start">
          <OffcanvasHeader>Offcanvas Title</OffcanvasHeader>
          <OffcanvasBody>Offcanvas body content.</OffcanvasBody>
        </Offcanvas>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Is Open
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: scrollable
        type: boolean
        label: Scrollable

  - label: OffcanvasHeader
    tagName: OffcanvasHeader
    category: Overlays
    snippet: <OffcanvasHeader>Offcanvas Title</OffcanvasHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: toggle
        type: expression
        label: Toggle

  - label: OffcanvasBody
    tagName: OffcanvasBody
    category: Overlays
    snippet: <OffcanvasBody>Offcanvas content here.</OffcanvasBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: Dropdown
    tagName: Dropdown
    category: Overlays
    snippet: |
      <UncontrolledDropdown>
          <DropdownToggle caret color="primary">Dropdown</DropdownToggle>
          <DropdownMenu>
            <DropdownItem>Action</DropdownItem>
            <DropdownItem>Another action</DropdownItem>
          </DropdownMenu>
        </UncontrolledDropdown>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Is Open
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Up, value: up }
          - { label: Down, value: down }
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: DropdownToggle
    tagName: DropdownToggle
    category: Overlays
    snippet: <DropdownToggle caret color="primary">Dropdown</DropdownToggle>
    props:
      - name: children
        type: expression
        label: Content
      - name: caret
        type: boolean
        label: Caret
      - name: color
        type: string
        label: Color

  - label: DropdownMenu
    tagName: DropdownMenu
    category: Overlays
    snippet: |
      <DropdownMenu>
          <DropdownItem>Action</DropdownItem>
          <DropdownItem>Another action</DropdownItem>
        </DropdownMenu>
    props:
      - name: children
        type: expression
        label: Content
      - name: end
        type: boolean
        label: End

  - label: DropdownItem
    tagName: DropdownItem
    category: Overlays
    snippet: <DropdownItem>Action</DropdownItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: header
        type: boolean
        label: Header
      - name: divider
        type: boolean
        label: Divider
      - name: disabled
        type: boolean
        label: Disabled
      - name: active
        type: boolean
        label: Active

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    snippet: |
      <span id="tooltip-target">Hover me</span>
      <UncontrolledTooltip target="tooltip-target">Tooltip text</UncontrolledTooltip>
    props:
      - name: children
        type: expression
        label: Content
      - name: target
        type: string
        label: Target
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <span id="popover-target">Click me</span>
      <UncontrolledPopover target="popover-target" placement="top">
          <div>Popover content</div>
        </UncontrolledPopover>
    props:
      - name: children
        type: expression
        label: Content
      - name: target
        type: string
        label: Target
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: UncontrolledTooltip
    tagName: UncontrolledTooltip
    category: Overlays
    snippet: |
      <span id="tip-anchor">Hover me</span>
      <UncontrolledTooltip target="tip-anchor">Tooltip text</UncontrolledTooltip>
    props:
      - name: children
        type: expression
        label: Content
      - name: target
        type: string
        label: Target

  - label: Collapse
    tagName: Collapse
    category: Overlays
    snippet: <Collapse isOpen><div className="p-2">Collapsed content</div></Collapse>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Is Open
      - name: horizontal
        type: boolean
        label: Horizontal

  - label: Fade
    tagName: Fade
    category: Overlays
    snippet: <Fade in><div className="p-2">Fade content</div></Fade>
    props:
      - name: children
        type: expression
        label: Content
      - name: in
        type: boolean
        label: In
`;
