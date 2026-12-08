export const RESHAPED_YAML = `name: Reshaped
# Reshaped design system — composable, production-focused React components.
# Ships a CSS file and a root provider. Roster + prop names verified against
# the published reshaped@3.4.0 package (dist/index.d.ts + per-component
# *.types.d.ts in dist/components).
source:
  npm: "reshaped"
  version: "3.4.0"

scope:
  - Reshaped
  - Theme
  - View
  - Container
  - Grid
  - Hidden
  - HiddenVisually
  - Divider
  - ScrollArea
  - Resizable
  - Card
  - Text
  - Link
  - Actionable
  - Icon
  - Image
  - Avatar
  - Badge
  - Button
  - MenuItem
  - Hotkey
  - Accordion
  - Tabs
  - Breadcrumbs
  - Pagination
  - Stepper
  - Timeline
  - ActionBar
  - Table
  - DropdownMenu
  - ContextMenu
  - Tooltip
  - Popover
  - Modal
  - Overlay
  - Scrim
  - Dismissible
  - Loader
  - Progress
  - ProgressIndicator
  - Skeleton
  - Alert
  - TextField
  - TextArea
  - PinField
  - Select
  - Autocomplete
  - Checkbox
  - CheckboxGroup
  - Radio
  - RadioGroup
  - Switch
  - Slider
  - FileUpload
  - FormControl
  - Calendar
  - Carousel

scopeNamespace: Reshaped

stylesheets:
  - "https://cdn.jsdelivr.net/npm/reshaped@3.4.0/dist/bundle.css"

themeModes:
  - light
  - dark

providers:
  - import: Reshaped
    props:
      theme: reshaped
      defaultColorMode:
        $mode:
          light: light
          dark: dark

tokens:
  colors:
    Primary: "#3d3dff"
    Critical: "#d43b3b"
    Positive: "#00a864"
    Warning: "#f19a00"

components:
  # --- Layout ---
  - label: View
    tagName: View
    category: Layout
    description: The core flex layout primitive — direction, gap, padding, alignment.
    snippet: |
      <View direction="column" gap={4} padding={4}>
          <View.Item>First</View.Item>
          <View.Item>Second</View.Item>
        </View>
    props:
      - name: children
        type: expression
        label: Content
      - name: direction
        type: expression
        label: Direction
      - name: gap
        type: expression
        label: Gap
      - name: padding
        type: expression
        label: Padding
      - name: align
        type: expression
        label: Align
      - name: justify
        type: expression
        label: Justify
      - name: wrap
        type: expression
        label: Wrap
      - name: backgroundColor
        type: string
        label: Background Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Neutral faded, value: neutral-faded }
          - { label: Primary, value: primary }
          - { label: Primary faded, value: primary-faded }
          - { label: Positive, value: positive }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Elevation base, value: elevation-base }
          - { label: Elevation raised, value: elevation-raised }
          - { label: Page, value: page }
      - name: borderRadius
        type: expression
        label: Border Radius

  - label: Container
    tagName: Container
    category: Layout
    description: Centers content with a max width and consistent page padding.
    snippet: |
      <Container width="800px" padding={4}>
          Centered content
        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: width
        type: expression
        label: Width
      - name: padding
        type: expression
        label: Padding
      - name: align
        type: expression
        label: Align
      - name: justify
        type: expression
        label: Justify

  - label: Grid
    tagName: Grid
    category: Layout
    description: CSS grid layout with responsive columns, rows, areas and gap.
    snippet: |
      <Grid columns={3} gap={3}>
          <Grid.Item>A</Grid.Item>
          <Grid.Item>B</Grid.Item>
          <Grid.Item colSpan={2}>C</Grid.Item>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: columns
        type: expression
        label: Columns
      - name: rows
        type: expression
        label: Rows
      - name: gap
        type: expression
        label: Gap
      - name: align
        type: expression
        label: Align
      - name: justify
        type: expression
        label: Justify

  - label: Hidden
    tagName: Hidden
    category: Layout
    description: Conditionally hides content, optionally per responsive breakpoint.
    snippet: |
      <Hidden hide={{ s: true, m: false }}>
          <Text>Visible from medium up</Text>
        </Hidden>
    props:
      - name: children
        type: expression
        label: Content
      - name: hide
        type: expression
        label: Hide
      - name: visibility
        type: boolean
        label: Use Visibility

  - label: Hidden Visually
    tagName: HiddenVisually
    category: Layout
    description: Visually hides content while keeping it available to screen readers.
    snippet: <HiddenVisually>Screen-reader only label</HiddenVisually>
    props:
      - name: children
        type: expression
        label: Content

  - label: Divider
    tagName: Divider
    category: Layout
    description: A horizontal or vertical separating line, optionally with content.
    snippet: <Divider />
    props:
      - name: vertical
        type: boolean
        label: Vertical
      - name: blank
        type: boolean
        label: Blank
      - name: contentPosition
        type: string
        label: Content Position
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
      - name: children
        type: expression
        label: Content

  - label: Scroll Area
    tagName: ScrollArea
    category: Layout
    description: A scrollable region with styled scrollbars.
    snippet: |
      <ScrollArea height="200px">
          <View gap={2}>
            <Text>Scrollable content</Text>
          </View>
        </ScrollArea>
    props:
      - name: children
        type: expression
        label: Content
      - name: height
        type: expression
        label: Height
      - name: maxHeight
        type: expression
        label: Max Height
      - name: scrollbarDisplay
        type: string
        label: Scrollbar Display
        options:
          - { label: Visible, value: visible }
          - { label: Hover, value: hover }
          - { label: Hidden, value: hidden }

  - label: Resizable
    tagName: Resizable
    category: Layout
    description: Resizable panels separated by draggable handles.
    snippet: |
      <Resizable height="200px">
          <Resizable.Item defaultSize="200px">Panel A</Resizable.Item>
          <Resizable.Handle />
          <Resizable.Item>Panel B</Resizable.Item>
        </Resizable>
    props:
      - name: children
        type: expression
        label: Content
      - name: height
        type: expression
        label: Height
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Bordered, value: bordered }
          - { label: Borderless, value: borderless }
      - name: gap
        type: expression
        label: Gap

  - label: Card
    tagName: Card
    category: Layout
    description: A surface container with padding, elevation and selectable state.
    snippet: |
      <Card padding={4}>
          Card content
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: expression
        label: Padding
      - name: bleed
        type: expression
        label: Bleed
      - name: selected
        type: boolean
        label: Selected
      - name: elevated
        type: boolean
        label: Elevated
      - name: href
        type: string
        label: Href

  - label: Action Bar
    tagName: ActionBar
    category: Layout
    description: A sticky top/bottom bar for primary actions.
    snippet: |
      <ActionBar position="bottom" padding={3}>
          <Button color="primary">Save</Button>
        </ActionBar>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: elevated
        type: boolean
        label: Elevated
      - name: padding
        type: expression
        label: Padding

  # --- Typography ---
  - label: Text
    tagName: Text
    category: Typography
    description: Typographic primitive covering titles, body and caption variants.
    snippet: <Text variant="body-1">Body text</Text>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Title 1, value: title-1 }
          - { label: Title 2, value: title-2 }
          - { label: Title 3, value: title-3 }
          - { label: Title 4, value: title-4 }
          - { label: Title 5, value: title-5 }
          - { label: Title 6, value: title-6 }
          - { label: Featured 1, value: featured-1 }
          - { label: Featured 2, value: featured-2 }
          - { label: Featured 3, value: featured-3 }
          - { label: Body 1, value: body-1 }
          - { label: Body 2, value: body-2 }
          - { label: Body 3, value: body-3 }
          - { label: Caption 1, value: caption-1 }
          - { label: Caption 2, value: caption-2 }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Regular, value: regular }
          - { label: Medium, value: medium }
          - { label: Bold, value: bold }
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Neutral faded, value: neutral-faded }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
          - { label: Disabled, value: disabled }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
      - name: maxLines
        type: number
        label: Max Lines

  - label: Link
    tagName: Link
    category: Typography
    description: An inline or standalone hyperlink.
    snippet: <Link href="#">Learn more</Link>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Plain, value: plain }
          - { label: Underline, value: underline }
      - name: color
        type: string
        label: Color
        options:
          - { label: Inherit, value: inherit }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Positive, value: positive }
          - { label: Warning, value: warning }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Actionable
    tagName: Actionable
    category: Typography
    description: A low-level clickable primitive — renders a button or link.
    snippet: <Actionable onClick={() => {}}>Click target</Actionable>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: disabled
        type: boolean
        label: Disabled

  - label: Icon
    tagName: Icon
    category: Typography
    description: Renders an SVG icon component at a token-driven size and color.
    snippet: <Icon svg={MyIcon} size={5} />
    props:
      - name: svg
        type: expression
        label: SVG
      - name: size
        type: expression
        label: Size
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Neutral faded, value: neutral-faded }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
          - { label: Disabled, value: disabled }

  # --- Data display ---
  - label: Image
    tagName: Image
    category: Data
    description: A responsive image with fallback and cover/contain display modes.
    snippet: <Image src="https://picsum.photos/200" alt="Sample" width="200px" height="120px" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: width
        type: expression
        label: Width
      - name: height
        type: expression
        label: Height
      - name: displayMode
        type: string
        label: Display Mode
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
      - name: borderRadius
        type: string
        label: Border Radius
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Avatar
    tagName: Avatar
    category: Data
    description: A user avatar from an image, initials or icon.
    snippet: <Avatar initials="DW" />
    props:
      - name: initials
        type: string
        label: Initials
      - name: src
        type: string
        label: Image Source
      - name: size
        type: expression
        label: Size
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Faded, value: faded }
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
      - name: squared
        type: boolean
        label: Squared

  - label: Badge
    tagName: Badge
    category: Data
    description: A small status or count label.
    snippet: <Badge color="primary">Badge</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Faded, value: faded }
          - { label: Outline, value: outline }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: rounded
        type: boolean
        label: Rounded

  - label: Table
    tagName: Table
    category: Data
    description: A composable data table with head, body, rows and cells.
    snippet: |
      <Table border>
          <Table.Head>
            <Table.Row>
              <Table.Heading>Name</Table.Heading>
              <Table.Heading>Role</Table.Heading>
            </Table.Row>
          </Table.Head>
          <Table.Body>
            <Table.Row>
              <Table.Cell>Ada</Table.Cell>
              <Table.Cell>Engineer</Table.Cell>
            </Table.Row>
            <Table.Row>
              <Table.Cell>Grace</Table.Cell>
              <Table.Cell>Designer</Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: border
        type: boolean
        label: Border
      - name: columnBorder
        type: boolean
        label: Column Border

  - label: Timeline
    tagName: Timeline
    category: Data
    description: A vertical list of chronological events.
    snippet: |
      <Timeline>
          <Timeline.Item>Created the project</Timeline.Item>
          <Timeline.Item>Invited the team</Timeline.Item>
          <Timeline.Item>Shipped v1</Timeline.Item>
        </Timeline>
    props:
      - name: children
        type: expression
        label: Content

  # --- Navigation ---
  - label: Accordion
    tagName: Accordion
    category: Navigation
    description: A single expandable/collapsible section (compose several together).
    snippet: |
      <Accordion>
          <Accordion.Trigger>Section title</Accordion.Trigger>
          <Accordion.Content>Section content goes here.</Accordion.Content>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultActive
        type: boolean
        label: Default Active
      - name: iconPosition
        type: string
        label: Icon Position
        options:
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: Tabs
    tagName: Tabs
    category: Navigation
    description: Layered sections of content shown one panel at a time.
    snippet: |
      <Tabs defaultValue="a">
          <Tabs.List>
            <Tabs.Item value="a">Account</Tabs.Item>
            <Tabs.Item value="b">Password</Tabs.Item>
          </Tabs.List>
          <Tabs.Panel value="a">Account settings</Tabs.Panel>
          <Tabs.Panel value="b">Password settings</Tabs.Panel>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Bordered, value: bordered }
          - { label: Borderless, value: borderless }
          - { label: Pills, value: pills }
          - { label: Pills elevated, value: pills-elevated }
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: itemWidth
        type: string
        label: Item Width
        options:
          - { label: Equal, value: equal }

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    description: A trail of links showing the current location in a hierarchy.
    snippet: |
      <Breadcrumbs>
          <Breadcrumbs.Item href="#">Home</Breadcrumbs.Item>
          <Breadcrumbs.Item href="#">Projects</Breadcrumbs.Item>
          <Breadcrumbs.Item>Current</Breadcrumbs.Item>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
      - name: separator
        type: expression
        label: Separator
      - name: defaultVisibleItems
        type: number
        label: Default Visible Items

  - label: Pagination
    tagName: Pagination
    category: Navigation
    description: Page navigation controls for paginated content.
    snippet: <Pagination total={10} defaultPage={1} previousAriaLabel="Previous page" nextAriaLabel="Next page" />
    props:
      - name: total
        type: number
        label: Total Pages
      - name: defaultPage
        type: number
        label: Default Page
      - name: previousAriaLabel
        type: string
        label: Previous Aria Label
      - name: nextAriaLabel
        type: string
        label: Next Aria Label

  - label: Stepper
    tagName: Stepper
    category: Navigation
    description: A multi-step progress indicator / wizard header.
    snippet: |
      <Stepper activeId={1}>
          <Stepper.Item title="Account" />
          <Stepper.Item title="Profile" />
          <Stepper.Item title="Done" />
        </Stepper>
    props:
      - name: children
        type: expression
        label: Content
      - name: activeId
        type: expression
        label: Active ID
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: labelDisplay
        type: expression
        label: Label Display

  - label: Carousel
    tagName: Carousel
    category: Navigation
    description: A horizontally scrollable slideshow of items.
    snippet: |
      <Carousel visibleItems={2} gap={3}>
          <View backgroundColor="neutral-faded" padding={6}>Slide 1</View>
          <View backgroundColor="neutral-faded" padding={6}>Slide 2</View>
          <View backgroundColor="neutral-faded" padding={6}>Slide 3</View>
        </Carousel>
    props:
      - name: children
        type: expression
        label: Content
      - name: visibleItems
        type: expression
        label: Visible Items
      - name: gap
        type: expression
        label: Gap
      - name: bleed
        type: expression
        label: Bleed
      - name: navigationDisplay
        type: string
        label: Navigation Display
        options:
          - { label: Hidden, value: hidden }

  - label: Menu Item
    tagName: MenuItem
    category: Navigation
    description: A selectable row used inside menus, lists and dropdowns.
    snippet: <MenuItem onClick={() => {}}>Menu item</MenuItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
      - name: size
        type: expression
        label: Size
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled
      - name: href
        type: string
        label: Href

  # --- Overlays ---
  - label: Dropdown Menu
    tagName: DropdownMenu
    category: Overlays
    description: A menu of actions anchored to a trigger.
    snippet: |
      <DropdownMenu>
          <DropdownMenu.Trigger>
            {(attributes) => <Button attributes={attributes}>Open menu</Button>}
          </DropdownMenu.Trigger>
          <DropdownMenu.Content>
            <DropdownMenu.Item>Edit</DropdownMenu.Item>
            <DropdownMenu.Item>Duplicate</DropdownMenu.Item>
            <DropdownMenu.Item color="critical">Delete</DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Bottom start, value: bottom-start }
          - { label: Bottom end, value: bottom-end }
      - name: width
        type: expression
        label: Width
      - name: defaultActive
        type: boolean
        label: Default Active

  - label: Context Menu
    tagName: ContextMenu
    category: Overlays
    description: A right-click menu anchored to its child target.
    snippet: |
      <ContextMenu>
          <Card padding={6}>Right-click me</Card>
          <ContextMenu.Content>
            <ContextMenu.Item>Cut</ContextMenu.Item>
            <ContextMenu.Item>Copy</ContextMenu.Item>
            <ContextMenu.Item>Paste</ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
      - name: width
        type: expression
        label: Width

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    description: A small floating label shown on hover or focus.
    snippet: |
      <Tooltip text="Helpful hint">
          {(attributes) => <Button attributes={attributes}>Hover me</Button>}
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Content
      - name: text
        type: expression
        label: Text
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: Popover
    tagName: Popover
    category: Overlays
    description: Rich floating content anchored to a trigger.
    snippet: |
      <Popover>
          <Popover.Trigger>
            {(attributes) => <Button attributes={attributes}>Open popover</Button>}
          </Popover.Trigger>
          <Popover.Content>
            <Text>Popover body content.</Text>
          </Popover.Content>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Elevated, value: elevated }
          - { label: Headless, value: headless }
      - name: padding
        type: number
        label: Padding
      - name: width
        type: expression
        label: Width
      - name: position
        type: string
        label: Position

  - label: Modal
    tagName: Modal
    category: Overlays
    description: A dialog rendered above the page, with a title and subtitle.
    snippet: |
      <Modal active onClose={() => {}}>
          <Modal.Title>Modal title</Modal.Title>
          <Modal.Subtitle>Supporting subtitle text.</Modal.Subtitle>
          <View paddingTop={4}>
            <Button color="primary">Confirm</Button>
          </View>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active
      - name: position
        type: expression
        label: Position
      - name: size
        type: expression
        label: Size
      - name: padding
        type: expression
        label: Padding
      - name: blurredOverlay
        type: boolean
        label: Blurred Overlay

  - label: Overlay
    tagName: Overlay
    category: Overlays
    description: A dimming backdrop layer that can close on click or escape.
    snippet: |
      <Overlay active onClose={() => {}}>
          <Card padding={6}>Overlaid content</Card>
        </Overlay>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active
      - name: transparent
        type: expression
        label: Transparent
      - name: blurred
        type: boolean
        label: Blurred

  - label: Scrim
    tagName: Scrim
    category: Overlays
    description: A gradient/solid scrim laid over background content for legibility.
    snippet: |
      <Scrim position="bottom">
          <Text color="neutral">Caption over media</Text>
        </Scrim>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Full, value: full }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: fill
        type: boolean
        label: Fill

  - label: Dismissible
    tagName: Dismissible
    category: Overlays
    description: Wraps content with a close button — for banners and toasts.
    snippet: |
      <Dismissible onClose={() => {}} closeAriaLabel="Close">
          <Text>Dismissible content</Text>
        </Dismissible>
    props:
      - name: children
        type: expression
        label: Content
      - name: closeAriaLabel
        type: string
        label: Close Aria Label
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Center, value: center }

  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: The primary action control with variants, colors and sizes.
    snippet: <Button color="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Outline, value: outline }
          - { label: Ghost, value: ghost }
          - { label: Faded, value: faded }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Positive, value: positive }
          - { label: Neutral, value: neutral }
          - { label: Media, value: media }
          - { label: Inherit, value: inherit }
      - name: size
        type: expression
        label: Size
      - name: fullWidth
        type: expression
        label: Full Width
      - name: rounded
        type: boolean
        label: Rounded
      - name: elevated
        type: boolean
        label: Elevated
      - name: disabled
        type: boolean
        label: Disabled
      - name: loading
        type: boolean
        label: Loading
      - name: href
        type: string
        label: Href

  - label: Hotkey
    tagName: Hotkey
    category: Buttons
    description: Renders a styled keyboard-shortcut hint.
    snippet: <Hotkey>⌘ K</Hotkey>
    props:
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active

  # --- Feedback ---
  - label: Alert
    tagName: Alert
    category: Feedback
    description: A contextual message banner with an optional title and icon.
    snippet: <Alert title="Heads up" color="primary">Something needs your attention.</Alert>
    props:
      - name: title
        type: expression
        label: Title
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
      - name: inline
        type: boolean
        label: Inline

  - label: Loader
    tagName: Loader
    category: Feedback
    description: An indeterminate spinner.
    snippet: <Loader />
    props:
      - name: size
        type: expression
        label: Size
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Positive, value: positive }
          - { label: Inherit, value: inherit }

  - label: Progress
    tagName: Progress
    category: Feedback
    description: A determinate linear progress bar.
    snippet: <Progress value={60} />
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
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Positive, value: positive }
          - { label: Media, value: media }

  - label: Progress Indicator
    tagName: ProgressIndicator
    category: Feedback
    description: A segmented step/dot indicator (e.g. carousel position).
    snippet: <ProgressIndicator total={4} activeIndex={1} />
    props:
      - name: total
        type: number
        label: Total
      - name: activeIndex
        type: number
        label: Active Index
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Media, value: media }

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    description: A placeholder shimmer block shown while content loads.
    snippet: <Skeleton width="100%" height="20px" />
    props:
      - name: width
        type: expression
        label: Width
      - name: height
        type: expression
        label: Height
      - name: borderRadius
        type: expression
        label: Border Radius

  # --- Forms ---
  - label: Form Control
    tagName: FormControl
    category: Forms
    description: Wraps a field with a label, helper text and error messaging.
    snippet: |
      <FormControl>
          <FormControl.Label>Email</FormControl.Label>
          <TextField name="email" placeholder="you@example.com" />
          <FormControl.Helper>We never share your email.</FormControl.Helper>
        </FormControl>
    props:
      - name: children
        type: expression
        label: Content
      - name: hasError
        type: boolean
        label: Has Error
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Text Field
    tagName: TextField
    category: Forms
    description: A single-line text input.
    snippet: <TextField name="field" placeholder="Enter value" />
    props:
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Faded, value: faded }
          - { label: Headless, value: headless }
      - name: size
        type: expression
        label: Size
      - name: multiline
        type: boolean
        label: Multiline
      - name: rounded
        type: boolean
        label: Rounded
      - name: disabled
        type: boolean
        label: Disabled
      - name: hasError
        type: boolean
        label: Has Error

  - label: Text Area
    tagName: TextArea
    category: Forms
    description: A multi-line text input.
    snippet: <TextArea name="description" placeholder="Enter text..." />
    props:
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Faded, value: faded }
          - { label: Headless, value: headless }
      - name: size
        type: expression
        label: Size
      - name: resize
        type: string
        label: Resize
        options:
          - { label: None, value: none }
          - { label: Auto, value: auto }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Pin Field
    tagName: PinField
    category: Forms
    description: A segmented input for codes and one-time passwords.
    snippet: <PinField name="otp" valueLength={4} />
    props:
      - name: name
        type: string
        label: Name
      - name: valueLength
        type: number
        label: Value Length
      - name: pattern
        type: string
        label: Pattern
        options:
          - { label: Numeric, value: numeric }
          - { label: Alphabetic, value: alphabetic }
          - { label: Alphanumeric, value: alphanumeric }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Faded, value: faded }
      - name: size
        type: expression
        label: Size

  - label: Select
    tagName: Select
    category: Forms
    description: A native-backed select with a list of options.
    snippet: |
      <Select name="framework" placeholder="Pick one" options={[
          { label: 'React', value: 'react' },
          { label: 'Vue', value: 'vue' },
          { label: 'Svelte', value: 'svelte' }
        ]} />
    props:
      - name: name
        type: string
        label: Name
      - name: options
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Faded, value: faded }
          - { label: Headless, value: headless }
      - name: size
        type: expression
        label: Size
      - name: disabled
        type: boolean
        label: Disabled

  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    description: A text field with an attached suggestion menu.
    snippet: |
      <Autocomplete name="fruit" placeholder="Search fruit">
          <Autocomplete.Item value="apple">Apple</Autocomplete.Item>
          <Autocomplete.Item value="banana">Banana</Autocomplete.Item>
          <Autocomplete.Item value="cherry">Cherry</Autocomplete.Item>
        </Autocomplete>
    props:
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A single boolean checkbox with an optional label.
    snippet: <Checkbox name="terms">Accept terms</Checkbox>
    props:
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled
      - name: hasError
        type: boolean
        label: Has Error

  - label: Checkbox Group
    tagName: CheckboxGroup
    category: Forms
    description: Groups checkboxes so they share a name and selected value array.
    snippet: |
      <CheckboxGroup name="prefs" defaultValue={['email']}>
          <Checkbox value="email">Email</Checkbox>
          <Checkbox value="sms">SMS</Checkbox>
          <Checkbox value="push">Push</Checkbox>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Name
      - name: defaultValue
        type: expression
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: hasError
        type: boolean
        label: Has Error

  - label: Radio
    tagName: Radio
    category: Forms
    description: A single radio option (use inside a Radio Group).
    snippet: <Radio name="plan" value="pro">Pro</Radio>
    props:
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Label
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio Group
    tagName: RadioGroup
    category: Forms
    description: A set of mutually exclusive radio options.
    snippet: |
      <RadioGroup name="plan" defaultValue="basic">
          <Radio value="basic">Basic</Radio>
          <Radio value="pro">Pro</Radio>
          <Radio value="team">Team</Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Name
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: hasError
        type: boolean
        label: Has Error

  - label: Switch
    tagName: Switch
    category: Forms
    description: An on/off toggle.
    snippet: <Switch name="notifications">Enable notifications</Switch>
    props:
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Label
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: reversed
        type: boolean
        label: Reversed
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    description: Lets the user select a value within a range.
    snippet: <Slider name="volume" defaultValue={40} min={0} max={100} />
    props:
      - name: name
        type: string
        label: Name
      - name: defaultValue
        type: number
        label: Default Value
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
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

  - label: File Upload
    tagName: FileUpload
    category: Forms
    description: A dropzone and trigger for selecting files.
    snippet: |
      <FileUpload>
          <FileUpload.Trigger>
            {(attributes) => <Button attributes={attributes}>Choose files</Button>}
          </FileUpload.Trigger>
        </FileUpload>
    props:
      - name: children
        type: expression
        label: Content

  - label: Calendar
    tagName: Calendar
    category: Forms
    description: A date or date-range picker calendar surface.
    snippet: <Calendar previousMonthAriaLabel="Previous month" nextMonthAriaLabel="Next month" />
    props:
      - name: range
        type: boolean
        label: Range
      - name: defaultValue
        type: expression
        label: Default Value
      - name: min
        type: expression
        label: Min
      - name: max
        type: expression
        label: Max
      - name: firstWeekDay
        type: number
        label: First Week Day

  # --- Theming ---
  - label: Theme
    tagName: Theme
    category: Theming
    description: Scopes a named theme and/or color mode to a subtree.
    snippet: |
      <Theme colorMode="dark">
          <Card padding={4}>
            <Text>Dark-themed region</Text>
          </Card>
        </Theme>
    props:
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Theme Name
      - name: colorMode
        type: string
        label: Color Mode
        options:
          - { label: Light, value: light }
          - { label: Dark, value: dark }
          - { label: Inverted, value: inverted }
`;
