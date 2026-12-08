export const FLOWBITE_REACT_YAML = `name: Flowbite React
# Flowbite React — prebuilt Tailwind components. Requires Tailwind at runtime
# for styling; the Play CDN does the job for previews. Roster + prop names
# verified against the flowbite-react@0.10.2 published package
# (dist/types/components) — equivalent to the v0.10.2 tag of
# github.com/themesberg/flowbite-react. Flowbite "color" props are named
# theme colors (info / success / failure / warning / gray / dark / light /
# purple), modelled as type: string with options.
source:
  npm: "flowbite-react"
  version: "0.10.2"

scope:
  - Accordion
  - Alert
  - Avatar
  - AvatarGroup
  - Badge
  - Banner
  - Breadcrumb
  - Button
  - ButtonGroup
  - Card
  - Carousel
  - Checkbox
  - Clipboard
  - Datepicker
  - Drawer
  - Dropdown
  - DropdownItem
  - DropdownHeader
  - DropdownDivider
  - FileInput
  - FloatingLabel
  - Footer
  - HelperText
  - Kbd
  - Label
  - ListGroup
  - MegaMenu
  - Modal
  - Navbar
  - Pagination
  - Popover
  - Progress
  - Radio
  - RangeSlider
  - Rating
  - Select
  - Sidebar
  - Spinner
  - Table
  - Tabs
  - TabItem
  - Textarea
  - TextInput
  - Timeline
  - Toast
  - ToggleSwitch
  - Tooltip

scopeNamespace: Flowbite

tailwind:
  render:
    enabled: true

tokens:
  colors:
    Primary: "#1C64F2"
    Success: "#0E9F6E"
    Warning: "#C27803"
    Failure: "#E02424"

components:
  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: A clickable button with theme color, size and outline variants.
    docsUrl: https://flowbite-react.com/docs/components/button
    snippet: <Button>Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Gray, value: gray }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Failure, value: failure }
          - { label: Purple, value: purple }
          - { label: Light, value: light }
          - { label: Dark, value: dark }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: href
        type: string
        label: Href
      - name: outline
        type: boolean
        label: Outline
      - name: pill
        type: boolean
        label: Pill
      - name: fullSized
        type: boolean
        label: Full Width
      - name: isProcessing
        type: boolean
        label: Processing
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button Group
    tagName: ButtonGroup
    category: Buttons
    description: Groups a set of buttons into a single attached control.
    docsUrl: https://flowbite-react.com/docs/components/button-group
    snippet: |
      <ButtonGroup>
          <Button color="gray">Profile</Button>
          <Button color="gray">Settings</Button>
          <Button color="gray">Messages</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: outline
        type: boolean
        label: Outline
      - name: pill
        type: boolean
        label: Pill

  # --- Forms ---
  - label: TextInput
    tagName: TextInput
    category: Forms
    description: A single-line text field with sizing and color states.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <TextInput placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
      - name: helperText
        type: expression
        label: Helper Text
      - name: shadow
        type: boolean
        label: Shadow
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Forms
    description: A multi-line text field.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <Textarea placeholder="Enter text..." rows={4} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: rows
        type: number
        label: Rows
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: shadow
        type: boolean
        label: Shadow
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    description: A styled native select dropdown.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: |
      <Select>
          <option>A</option>
          <option>B</option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: FileInput
    tagName: FileInput
    category: Forms
    description: A file upload input with sizing and helper text.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <FileInput helperText="PNG, JPG up to 2MB" />
    props:
      - name: helperText
        type: expression
        label: Helper Text
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: FloatingLabel
    tagName: FloatingLabel
    category: Forms
    description: A text field whose label floats above the value on focus.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <FloatingLabel variant="outlined" label="Your name" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Filled, value: filled }
          - { label: Outlined, value: outlined }
          - { label: Standard, value: standard }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Success, value: success }
          - { label: Error, value: error }
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
      - name: helperText
        type: string
        label: Helper Text
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A checkbox toggle for boolean or multi-select values.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <Checkbox defaultChecked />
    props:
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Forms
    description: A single radio button for mutually exclusive choices.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <Radio name="plan" value="basic" defaultChecked />
    props:
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: ToggleSwitch
    tagName: ToggleSwitch
    category: Forms
    description: An on/off switch with an optional label.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <ToggleSwitch checked={true} onChange={() => {}} label="Enable" />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    description: A slider input for selecting a numeric value in a range.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <RangeSlider min={0} max={100} defaultValue={50} />
    props:
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: defaultValue
        type: number
        label: Default Value
      - name: sizing
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Label
    tagName: Label
    category: Forms
    description: A form field label with optional color states.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <Label htmlFor="email">Email address</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: htmlFor
        type: string
        label: For
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
      - name: disabled
        type: boolean
        label: Disabled

  - label: HelperText
    tagName: HelperText
    category: Forms
    description: Small helper or validation text shown beneath a field.
    docsUrl: https://flowbite-react.com/docs/components/forms
    snippet: <HelperText>We will never share your details.</HelperText>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }

  - label: Datepicker
    tagName: Datepicker
    category: Forms
    description: A calendar popover for selecting a date.
    docsUrl: https://flowbite-react.com/docs/components/datepicker
    snippet: <Datepicker />
    props:
      - name: inline
        type: boolean
        label: Inline
      - name: autoHide
        type: boolean
        label: Auto Hide
      - name: showClearButton
        type: boolean
        label: Show Clear Button
      - name: showTodayButton
        type: boolean
        label: Show Today Button
      - name: weekStart
        type: number
        label: Week Start
      - name: language
        type: string
        label: Language

  # --- Containers ---
  - label: Card
    tagName: Card
    category: Containers
    description: A bordered content container, optionally with an image.
    docsUrl: https://flowbite-react.com/docs/components/card
    snippet: |
      <Card>
          <h5 className="text-2xl font-bold tracking-tight">Card title</h5>
          <p className="font-normal">Card body</p>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: imgSrc
        type: string
        label: Image Src
      - name: className
        type: string
        label: Class

  - label: Accordion
    tagName: Accordion
    category: Containers
    description: Vertically stacked, expandable panels.
    docsUrl: https://flowbite-react.com/docs/components/accordion
    snippet: |
      <Accordion>
          <Accordion.Panel>
            <Accordion.Title>What is Flowbite?</Accordion.Title>
            <Accordion.Content>An open-source component library.</Accordion.Content>
          </Accordion.Panel>
          <Accordion.Panel>
            <Accordion.Title>Is it free?</Accordion.Title>
            <Accordion.Content>Yes, it is open source.</Accordion.Content>
          </Accordion.Panel>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Panels
      - name: alwaysOpen
        type: boolean
        label: Always Open
      - name: flush
        type: boolean
        label: Flush
      - name: collapseAll
        type: boolean
        label: Collapse All

  - label: Tabs
    tagName: Tabs
    category: Containers
    description: Layered sections of content shown one panel at a time.
    docsUrl: https://flowbite-react.com/docs/components/tab
    snippet: |
      <Tabs aria-label="Tabs">
          <Tabs.Item active title="Profile">Profile tab</Tabs.Item>
          <Tabs.Item title="Dashboard">Dashboard tab</Tabs.Item>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Underline, value: underline }
          - { label: Pills, value: pills }
          - { label: Full Width, value: fullWidth }

  - label: Modal
    tagName: Modal
    category: Containers
    description: A dialog overlay rendered above the page.
    docsUrl: https://flowbite-react.com/docs/components/modal
    snippet: |
      <Modal show={true} onClose={() => {}}>
          <Modal.Header>Terms of Service</Modal.Header>
          <Modal.Body>
            <p>Modal body content goes here.</p>
          </Modal.Body>
          <Modal.Footer>
            <Button>Accept</Button>
            <Button color="gray">Decline</Button>
          </Modal.Footer>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: popup
        type: boolean
        label: Popup
      - name: dismissible
        type: boolean
        label: Dismissible
      - name: size
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: position
        type: string
        label: Position
        options:
          - { label: Center, value: center }
          - { label: Top center, value: top-center }
          - { label: Bottom center, value: bottom-center }

  - label: Drawer
    tagName: Drawer
    category: Containers
    description: An off-canvas panel that slides in from a screen edge.
    docsUrl: https://flowbite-react.com/docs/components/drawer
    snippet: |
      <Drawer open={true} onClose={() => {}}>
          <Drawer.Header title="Menu" />
          <Drawer.Items>
            <p>Drawer content goes here.</p>
          </Drawer.Items>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: edge
        type: boolean
        label: Edge

  - label: Popover
    tagName: Popover
    category: Containers
    description: Rich floating content anchored to a trigger element.
    docsUrl: https://flowbite-react.com/docs/components/popover
    snippet: |
      <Popover content={<div className="p-3">Popover body content.</div>}>
          <Button>Open popover</Button>
        </Popover>
    props:
      - name: children
        type: expression
        label: Trigger
      - name: content
        type: expression
        label: Content
      - name: trigger
        type: string
        label: Trigger Event
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: arrow
        type: boolean
        label: Arrow

  - label: Clipboard
    tagName: Clipboard
    category: Containers
    description: A copy-to-clipboard button for a text value.
    docsUrl: https://flowbite-react.com/docs/components/clipboard
    snippet: <Clipboard valueToCopy="npm install flowbite-react" label="Copy" />
    props:
      - name: valueToCopy
        type: string
        label: Value To Copy
      - name: label
        type: string
        label: Label

  # --- Navigation ---
  - label: Navbar
    tagName: Navbar
    category: Navigation
    description: A responsive top navigation bar with brand and links.
    docsUrl: https://flowbite-react.com/docs/components/navbar
    snippet: |
      <Navbar fluid rounded>
          <Navbar.Brand href="#">
            <span className="self-center whitespace-nowrap text-xl font-semibold">Flowbite</span>
          </Navbar.Brand>
          <Navbar.Toggle />
          <Navbar.Collapse>
            <Navbar.Link href="#" active>Home</Navbar.Link>
            <Navbar.Link href="#">About</Navbar.Link>
            <Navbar.Link href="#">Services</Navbar.Link>
          </Navbar.Collapse>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: fluid
        type: boolean
        label: Fluid
      - name: rounded
        type: boolean
        label: Rounded
      - name: border
        type: boolean
        label: Border

  - label: Sidebar
    tagName: Sidebar
    category: Navigation
    description: A vertical navigation sidebar with grouped items.
    docsUrl: https://flowbite-react.com/docs/components/sidebar
    snippet: |
      <Sidebar aria-label="Sidebar">
          <Sidebar.Items>
            <Sidebar.ItemGroup>
              <Sidebar.Item href="#">Dashboard</Sidebar.Item>
              <Sidebar.Item href="#">Kanban</Sidebar.Item>
              <Sidebar.Item href="#">Inbox</Sidebar.Item>
            </Sidebar.ItemGroup>
          </Sidebar.Items>
        </Sidebar>
    props:
      - name: children
        type: expression
        label: Content
      - name: collapsed
        type: boolean
        label: Collapsed
      - name: collapseBehavior
        type: string
        label: Collapse Behavior
        options:
          - { label: Collapse, value: collapse }
          - { label: Hide, value: hide }

  - label: MegaMenu
    tagName: MegaMenu
    category: Navigation
    description: A navbar variant with a large multi-column dropdown.
    docsUrl: https://flowbite-react.com/docs/components/mega-menu
    snippet: |
      <MegaMenu>
          <MegaMenu.Dropdown toggle={<>Company</>}>
            <ul className="grid grid-cols-2">
              <li><a href="#">About us</a></li>
              <li><a href="#">Careers</a></li>
            </ul>
          </MegaMenu.Dropdown>
        </MegaMenu>
    props:
      - name: children
        type: expression
        label: Content
      - name: fluid
        type: boolean
        label: Fluid
      - name: rounded
        type: boolean
        label: Rounded

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    description: A trail of links showing the current page hierarchy.
    docsUrl: https://flowbite-react.com/docs/components/breadcrumb
    snippet: |
      <Breadcrumb>
          <Breadcrumb.Item href="#">Home</Breadcrumb.Item>
          <Breadcrumb.Item href="#">Projects</Breadcrumb.Item>
          <Breadcrumb.Item>Flowbite</Breadcrumb.Item>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Items

  - label: Dropdown
    tagName: Dropdown
    category: Navigation
    description: A button that opens a menu of actions or links.
    docsUrl: https://flowbite-react.com/docs/components/dropdown
    snippet: |
      <Dropdown label="Options" dismissOnClick={false}>
          <Dropdown.Header>Signed in as user</Dropdown.Header>
          <Dropdown.Item>Dashboard</Dropdown.Item>
          <Dropdown.Item>Settings</Dropdown.Item>
          <Dropdown.Divider />
          <Dropdown.Item>Sign out</Dropdown.Item>
        </Dropdown>
    props:
      - name: children
        type: expression
        label: Items
      - name: label
        type: expression
        label: Label
      - name: inline
        type: boolean
        label: Inline
      - name: dismissOnClick
        type: boolean
        label: Dismiss On Click
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }

  - label: Pagination
    tagName: Pagination
    category: Navigation
    description: Page navigation controls for paginated content.
    docsUrl: https://flowbite-react.com/docs/components/pagination
    snippet: <Pagination currentPage={1} totalPages={10} onPageChange={() => {}} />
    props:
      - name: currentPage
        type: number
        label: Current Page
      - name: totalPages
        type: number
        label: Total Pages
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Navigation, value: navigation }
          - { label: Pagination, value: pagination }
          - { label: Table, value: table }
      - name: showIcons
        type: boolean
        label: Show Icons
      - name: previousLabel
        type: string
        label: Previous Label
      - name: nextLabel
        type: string
        label: Next Label

  - label: Footer
    tagName: Footer
    category: Navigation
    description: A page footer with brand, link groups and copyright.
    docsUrl: https://flowbite-react.com/docs/components/footer
    snippet: |
      <Footer container>
          <Footer.Copyright href="#" by="Flowbite" year={2024} />
          <Footer.LinkGroup>
            <Footer.Link href="#">About</Footer.Link>
            <Footer.Link href="#">Privacy Policy</Footer.Link>
            <Footer.Link href="#">Contact</Footer.Link>
          </Footer.LinkGroup>
        </Footer>
    props:
      - name: children
        type: expression
        label: Content
      - name: container
        type: boolean
        label: Container
      - name: bgDark
        type: boolean
        label: Dark Background

  # --- Data display ---
  - label: Table
    tagName: Table
    category: Data
    description: A styled data table with head, body and rows.
    docsUrl: https://flowbite-react.com/docs/components/table
    snippet: |
      <Table>
          <Table.Head>
            <Table.HeadCell>Name</Table.HeadCell>
            <Table.HeadCell>Role</Table.HeadCell>
          </Table.Head>
          <Table.Body>
            <Table.Row>
              <Table.Cell>Alice</Table.Cell>
              <Table.Cell>Designer</Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Bob</Table.Cell>
              <Table.Cell>Engineer</Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: striped
        type: boolean
        label: Striped
      - name: hoverable
        type: boolean
        label: Hoverable

  - label: ListGroup
    tagName: ListGroup
    category: Data
    description: A vertical list of links or buttons.
    docsUrl: https://flowbite-react.com/docs/components/list-group
    snippet: |
      <ListGroup>
          <ListGroup.Item active>Profile</ListGroup.Item>
          <ListGroup.Item>Settings</ListGroup.Item>
          <ListGroup.Item>Messages</ListGroup.Item>
          <ListGroup.Item>Download</ListGroup.Item>
        </ListGroup>
    props:
      - name: children
        type: expression
        label: Items

  - label: Timeline
    tagName: Timeline
    category: Data
    description: A vertical sequence of dated events.
    docsUrl: https://flowbite-react.com/docs/components/timeline
    snippet: |
      <Timeline>
          <Timeline.Item>
            <Timeline.Point />
            <Timeline.Content>
              <Timeline.Time>February 2024</Timeline.Time>
              <Timeline.Title>Application UI v2.0</Timeline.Title>
              <Timeline.Body>Get started with components and pages.</Timeline.Body>
            </Timeline.Content>
          </Timeline.Item>
          <Timeline.Item>
            <Timeline.Point />
            <Timeline.Content>
              <Timeline.Time>March 2024</Timeline.Time>
              <Timeline.Title>Marketing UI</Timeline.Title>
              <Timeline.Body>Build landing pages faster.</Timeline.Body>
            </Timeline.Content>
          </Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Items
      - name: horizontal
        type: boolean
        label: Horizontal

  - label: Avatar
    tagName: Avatar
    category: Data
    description: A user avatar with image, initials and status.
    docsUrl: https://flowbite-react.com/docs/components/avatar
    snippet: <Avatar rounded placeholderInitials="DW" />
    props:
      - name: img
        type: string
        label: Image
      - name: rounded
        type: boolean
        label: Rounded
      - name: bordered
        type: boolean
        label: Bordered
      - name: placeholderInitials
        type: string
        label: Initials
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: status
        type: string
        label: Status
        options:
          - { label: Online, value: online }
          - { label: Busy, value: busy }
          - { label: Away, value: away }
          - { label: Offline, value: offline }
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Failure, value: failure }
          - { label: Warning, value: warning }
          - { label: Purple, value: purple }

  - label: Avatar Group
    tagName: AvatarGroup
    category: Data
    description: A stacked, overlapping group of avatars.
    docsUrl: https://flowbite-react.com/docs/components/avatar
    snippet: |
      <AvatarGroup>
          <Avatar rounded stacked placeholderInitials="AB" />
          <Avatar rounded stacked placeholderInitials="CD" />
          <Avatar rounded stacked placeholderInitials="EF" />
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Avatars

  - label: Rating
    tagName: Rating
    category: Data
    description: A star rating display.
    docsUrl: https://flowbite-react.com/docs/components/rating
    snippet: |
      <Rating>
          <Rating.Star />
          <Rating.Star />
          <Rating.Star />
          <Rating.Star />
          <Rating.Star filled={false} />
        </Rating>
    props:
      - name: children
        type: expression
        label: Stars
      - name: size
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }

  - label: Kbd
    tagName: Kbd
    category: Data
    description: Renders a keyboard key or shortcut.
    docsUrl: https://flowbite-react.com/docs/components/kbd
    snippet: <Kbd>Ctrl</Kbd>
    props:
      - name: children
        type: expression
        label: Key

  # --- Feedback ---
  - label: Alert
    tagName: Alert
    category: Feedback
    description: A contextual feedback message with a theme color.
    docsUrl: https://flowbite-react.com/docs/components/alert
    snippet: <Alert color="info">An info alert with extra context.</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Gray, value: gray }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Failure, value: failure }
      - name: rounded
        type: boolean
        label: Rounded
      - name: withBorderAccent
        type: boolean
        label: Border Accent

  - label: Banner
    tagName: Banner
    category: Feedback
    description: A full-width promotional or informational banner.
    docsUrl: https://flowbite-react.com/docs/components/banner
    snippet: |
      <Banner>
          <div className="flex w-full items-center justify-between border-b border-gray-200 bg-gray-50 p-4">
            <p className="text-sm">New brand identity has been launched.</p>
            <Banner.CollapseButton color="gray">×</Banner.CollapseButton>
          </div>
        </Banner>
    props:
      - name: children
        type: expression
        label: Content

  - label: Badge
    tagName: Badge
    category: Feedback
    description: A small count or status label.
    docsUrl: https://flowbite-react.com/docs/components/badge
    snippet: <Badge color="info">Badge</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Gray, value: gray }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Failure, value: failure }
          - { label: Purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
      - name: href
        type: string
        label: Href

  - label: Spinner
    tagName: Spinner
    category: Feedback
    description: An animated loading indicator.
    docsUrl: https://flowbite-react.com/docs/components/spinner
    snippet: <Spinner aria-label="Loading" />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: color
        type: string
        label: Color
        options:
          - { label: Info, value: info }
          - { label: Gray, value: gray }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Failure, value: failure }
          - { label: Purple, value: purple }
      - name: light
        type: boolean
        label: Light

  - label: Progress
    tagName: Progress
    category: Feedback
    description: A linear progress bar.
    docsUrl: https://flowbite-react.com/docs/components/progress
    snippet: <Progress progress={60} />
    props:
      - name: progress
        type: number
        label: Value
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Blue, value: blue }
          - { label: Green, value: green }
          - { label: Red, value: red }
          - { label: Yellow, value: yellow }
          - { label: Purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: textLabel
        type: string
        label: Text Label
      - name: labelProgress
        type: boolean
        label: Show Progress Label
      - name: labelText
        type: boolean
        label: Show Text Label

  - label: Toast
    tagName: Toast
    category: Feedback
    description: A transient notification message.
    docsUrl: https://flowbite-react.com/docs/components/toast
    snippet: |
      <Toast>
          <div className="text-sm font-normal">A new message arrived.</div>
          <Toast.Toggle />
        </Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: duration
        type: number
        label: Duration

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    description: A small floating label shown on hover or focus.
    docsUrl: https://flowbite-react.com/docs/components/tooltip
    snippet: |
      <Tooltip content="Helpful hint">
          <Button>Hover me</Button>
        </Tooltip>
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
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: trigger
        type: string
        label: Trigger Event
        options:
          - { label: Hover, value: hover }
          - { label: Click, value: click }
      - name: style
        type: string
        label: Style
        options:
          - { label: Dark, value: dark }
          - { label: Light, value: light }
          - { label: Auto, value: auto }
      - name: arrow
        type: boolean
        label: Arrow

  # --- Media ---
  - label: Carousel
    tagName: Carousel
    category: Media
    description: A slideshow for cycling through images or content.
    docsUrl: https://flowbite-react.com/docs/components/carousel
    snippet: |
      <Carousel>
          <div className="flex h-full items-center justify-center bg-gray-200">Slide 1</div>
          <div className="flex h-full items-center justify-center bg-gray-300">Slide 2</div>
          <div className="flex h-full items-center justify-center bg-gray-400">Slide 3</div>
        </Carousel>
    props:
      - name: children
        type: expression
        label: Slides
      - name: indicators
        type: boolean
        label: Indicators
      - name: slide
        type: boolean
        label: Auto Slide
      - name: slideInterval
        type: number
        label: Slide Interval
      - name: pauseOnHover
        type: boolean
        label: Pause On Hover
`;
