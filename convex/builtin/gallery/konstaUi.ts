export const KONSTA_UI_YAML = `name: Konsta UI
# Konsta UI — mobile iOS / Material components built on Tailwind. The App
# wrapper provides the runtime theme selector (iOS vs Material) via an internal
# KonstaProvider, so every snippet renders inside that context. Roster verified
# against the konsta React source tree (src/react/components + the
# konsta-react.js export barrel). Components export from the \`konsta/react\`
# subpath (the package has no root entry); 3.1.4 is the latest published 3.1.x
# (3.1.13 was never published and 404s on esm.sh).
source:
  npm: "konsta/react"
  version: "3.1.4"

# Precompiled Konsta theme CSS (the konstaConfig Tailwind wrapper output, which
# the Play CDN can't run). Regenerate with scripts/regen-plugin-css.sh.
stylesheets:
  - "/builtin-css/konsta.css"

scope:
  - App
  - Page
  - Navbar
  - NavbarBackLink
  - Toolbar
  - Tabbar
  - TabbarLink
  - Panel
  - Block
  - BlockTitle
  - BlockHeader
  - BlockFooter
  - List
  - ListItem
  - ListInput
  - ListButton
  - ListGroup
  - MenuList
  - MenuListItem
  - Button
  - Link
  - Fab
  - Stepper
  - Segmented
  - SegmentedButton
  - Checkbox
  - Radio
  - Toggle
  - Range
  - Searchbar
  - Card
  - Chip
  - Badge
  - Icon
  - Preloader
  - Progressbar
  - Breadcrumbs
  - BreadcrumbsItem
  - BreadcrumbsCollapsed
  - Dialog
  - DialogButton
  - Popup
  - Popover
  - Sheet
  - Actions
  - ActionsGroup
  - ActionsButton
  - ActionsLabel
  - Toast
  - Notification
  - Messagebar
  - Message
  - Messages
  - MessagesTitle
  - Table
  - TableHead
  - TableBody
  - TableRow
  - TableCell

scopeNamespace: Konsta

tailwind:
  render:
    enabled: true

providers:
  - import: App
    props:
      theme: ios

tokens:
  colors:
    iOS: "#007aff"
    Material: "#6750a4"

components:
  # --- App shell & navigation ---
  - label: Page
    tagName: Page
    category: Shell
    description: Scrollable page container that fills the App viewport.
    docsUrl: https://konstaui.com/react/page
    snippet: |
      <Page>
          <Navbar title="Home" />
          <Block strong>Page content goes here.</Block>
        </Page>
    props:
      - name: children
        type: expression
        label: Content
      - name: component
        type: string
        label: Element

  - label: Navbar
    tagName: Navbar
    category: Shell
    description: Top app bar with title, subtitle and left/right slots.
    docsUrl: https://konstaui.com/react/navbar
    snippet: <Navbar title="Title" subtitle="Subtitle" />
    props:
      - name: title
        type: expression
        label: Title
      - name: subtitle
        type: expression
        label: Subtitle
      - name: left
        type: expression
        label: Left
      - name: right
        type: expression
        label: Right
      - name: subnavbar
        type: expression
        label: Subnavbar
      - name: centerTitle
        type: boolean
        label: Center Title
      - name: large
        type: boolean
        label: Large
      - name: medium
        type: boolean
        label: Medium
      - name: transparent
        type: boolean
        label: Transparent
      - name: translucent
        type: boolean
        label: Translucent
      - name: outline
        type: boolean
        label: Outline
      - name: colors
        type: expression
        label: Colors

  - label: Navbar Back Link
    tagName: NavbarBackLink
    category: Shell
    description: Back navigation link styled for the Navbar left slot.
    docsUrl: https://konstaui.com/react/navbar
    snippet: <NavbarBackLink text="Back" />
    props:
      - name: text
        type: string
        label: Text
      - name: showText
        type: expression
        label: Show Text
      - name: onClick
        type: expression
        label: On Click

  - label: Toolbar
    tagName: Toolbar
    category: Shell
    description: Bottom or top toolbar; can host tabbar links.
    docsUrl: https://konstaui.com/react/toolbar
    snippet: |
      <Toolbar>
          <Link toolbar>Left</Link>
          <Link toolbar>Right</Link>
        </Toolbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: top
        type: boolean
        label: Top
      - name: tabbar
        type: boolean
        label: Tabbar
      - name: tabbarIcons
        type: boolean
        label: Tabbar Icons
      - name: translucent
        type: boolean
        label: Translucent
      - name: outline
        type: boolean
        label: Outline
      - name: colors
        type: expression
        label: Colors

  - label: Tabbar
    tagName: Tabbar
    category: Shell
    description: Bottom tab bar containing TabbarLink items.
    docsUrl: https://konstaui.com/react/tabbar
    snippet: |
      <Tabbar labels icons className="left-0 bottom-0 fixed">
          <TabbarLink active label="Home" />
          <TabbarLink label="Search" />
          <TabbarLink label="Settings" />
        </Tabbar>
    props:
      - name: children
        type: expression
        label: Links
      - name: labels
        type: boolean
        label: Labels
      - name: icons
        type: boolean
        label: Icons

  - label: Tabbar Link
    tagName: TabbarLink
    category: Shell
    description: A single tab within a Tabbar, with icon and label.
    docsUrl: https://konstaui.com/react/tabbar
    snippet: <TabbarLink active label="Home" />
    props:
      - name: label
        type: expression
        label: Label
      - name: icon
        type: expression
        label: Icon
      - name: active
        type: boolean
        label: Active
      - name: colors
        type: expression
        label: Colors

  - label: Panel
    tagName: Panel
    category: Shell
    description: A side panel / drawer that slides in from an edge.
    docsUrl: https://konstaui.com/react/panel
    snippet: |
      <Panel opened side="left">
          <Page>
            <Navbar title="Panel" />
            <Block>Side panel content.</Block>
          </Page>
        </Panel>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: side
        type: string
        label: Side
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size
      - name: floating
        type: boolean
        label: Floating
      - name: backdrop
        type: boolean
        label: Backdrop

  # --- Layout & content ---
  - label: Block
    tagName: Block
    category: Layout
    description: A padded content block, the primary layout container.
    docsUrl: https://konstaui.com/react/block
    snippet: |
      <Block strong>
          Content
        </Block>
    props:
      - name: children
        type: expression
        label: Content
      - name: strong
        type: boolean
        label: Strong
      - name: inset
        type: boolean
        label: Inset
      - name: outline
        type: boolean
        label: Outline
      - name: nested
        type: boolean
        label: Nested
      - name: colors
        type: expression
        label: Colors

  - label: Block Title
    tagName: BlockTitle
    category: Layout
    description: A heading shown above a Block or List.
    docsUrl: https://konstaui.com/react/block-title
    snippet: <BlockTitle>Section Title</BlockTitle>
    props:
      - name: children
        type: expression
        label: Text
      - name: large
        type: boolean
        label: Large
      - name: medium
        type: boolean
        label: Medium
      - name: withBlock
        type: boolean
        label: With Block

  - label: Block Header
    tagName: BlockHeader
    category: Layout
    description: Small uppercase header text above a Block.
    docsUrl: https://konstaui.com/react/block-header
    snippet: <BlockHeader>Header</BlockHeader>
    props:
      - name: children
        type: expression
        label: Text
      - name: inset
        type: boolean
        label: Inset

  - label: Block Footer
    tagName: BlockFooter
    category: Layout
    description: Small footer / helper text below a Block.
    docsUrl: https://konstaui.com/react/block-footer
    snippet: <BlockFooter>Footer text.</BlockFooter>
    props:
      - name: children
        type: expression
        label: Text
      - name: inset
        type: boolean
        label: Inset

  - label: Card
    tagName: Card
    category: Layout
    description: A card surface with optional header and footer.
    docsUrl: https://konstaui.com/react/card
    snippet: |
      <Card header="Card header" footer="Card footer">
          Card content
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: header
        type: expression
        label: Header
      - name: footer
        type: expression
        label: Footer
      - name: raised
        type: boolean
        label: Raised
      - name: outline
        type: boolean
        label: Outline
      - name: headerDivider
        type: boolean
        label: Header Divider
      - name: footerDivider
        type: boolean
        label: Footer Divider
      - name: colors
        type: expression
        label: Colors

  # --- Lists ---
  - label: List
    tagName: List
    category: Lists
    description: A list container for ListItem / ListInput / ListButton rows.
    docsUrl: https://konstaui.com/react/list
    snippet: |
      <List strong inset>
          <ListItem title="Item A" />
          <ListItem title="Item B" />
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: strong
        type: boolean
        label: Strong
      - name: inset
        type: boolean
        label: Inset
      - name: outline
        type: boolean
        label: Outline
      - name: dividers
        type: boolean
        label: Dividers
      - name: nested
        type: boolean
        label: Nested
      - name: menuList
        type: boolean
        label: Menu List
      - name: colors
        type: expression
        label: Colors

  - label: List Item
    tagName: ListItem
    category: Lists
    description: A list row with title, subtitle, media and after slots.
    docsUrl: https://konstaui.com/react/list-item
    snippet: <ListItem title="Item" subtitle="Subtitle" after="99+" />
    props:
      - name: title
        type: expression
        label: Title
      - name: subtitle
        type: expression
        label: Subtitle
      - name: text
        type: expression
        label: Text
      - name: after
        type: expression
        label: After
      - name: media
        type: expression
        label: Media
      - name: header
        type: expression
        label: Header
      - name: footer
        type: expression
        label: Footer
      - name: link
        type: boolean
        label: Link
      - name: chevron
        type: boolean
        label: Chevron
      - name: href
        type: string
        label: URL

  - label: List Input
    tagName: ListInput
    category: Lists
    description: A labelled form input rendered as a list row.
    docsUrl: https://konstaui.com/react/list-input
    snippet: |
      <List strong inset>
          <ListInput label="Name" type="text" placeholder="Your name" />
        </List>
    props:
      - name: label
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Email, value: email }
          - { label: Password, value: password }
          - { label: Number, value: number }
          - { label: Tel, value: tel }
          - { label: URL, value: url }
          - { label: Textarea, value: textarea }
          - { label: Select, value: select }
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: expression
        label: Value
      - name: info
        type: string
        label: Info
      - name: error
        type: expression
        label: Error
      - name: floatingLabel
        type: boolean
        label: Floating Label
      - name: outline
        type: boolean
        label: Outline
      - name: clearButton
        type: boolean
        label: Clear Button
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled

  - label: List Button
    tagName: ListButton
    category: Lists
    description: A full-width tappable list row that acts as a button.
    docsUrl: https://konstaui.com/react/list-button
    snippet: |
      <List strong inset>
          <ListButton>Sign out</ListButton>
        </List>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: colors
        type: expression
        label: Colors

  - label: List Group
    tagName: ListGroup
    category: Lists
    description: Groups list rows under a sticky group title within a List.
    docsUrl: https://konstaui.com/react/list-group
    snippet: |
      <List strong inset>
          <ListGroup>
            <ListItem title="Group" groupTitle />
            <ListItem title="Item A" />
            <ListItem title="Item B" />
          </ListGroup>
        </List>
    props:
      - name: children
        type: expression
        label: Items

  - label: Menu List
    tagName: MenuList
    category: Lists
    description: A horizontal menu list, typically used inside a Panel.
    docsUrl: https://konstaui.com/react/menu-list
    snippet: |
      <MenuList>
          <MenuListItem active title="Home" />
          <MenuListItem title="Settings" />
        </MenuList>
    props:
      - name: children
        type: expression
        label: Items

  - label: Menu List Item
    tagName: MenuListItem
    category: Lists
    description: A single item inside a MenuList.
    docsUrl: https://konstaui.com/react/menu-list
    snippet: <MenuListItem active title="Home" />
    props:
      - name: title
        type: expression
        label: Title
      - name: children
        type: expression
        label: Content
      - name: active
        type: boolean
        label: Active
      - name: href
        type: string
        label: URL

  # --- Buttons & actions ---
  - label: Button
    tagName: Button
    category: Buttons
    description: A tappable button with iOS / Material styling variants.
    docsUrl: https://konstaui.com/react/button
    snippet: <Button>Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: large
        type: boolean
        label: Large
      - name: small
        type: boolean
        label: Small
      - name: rounded
        type: boolean
        label: Rounded
      - name: outline
        type: boolean
        label: Outline
      - name: clear
        type: boolean
        label: Clear
      - name: tonal
        type: boolean
        label: Tonal
      - name: raised
        type: boolean
        label: Raised
      - name: inline
        type: boolean
        label: Inline
      - name: disabled
        type: boolean
        label: Disabled
      - name: href
        type: string
        label: URL
      - name: colors
        type: expression
        label: Colors

  - label: Link
    tagName: Link
    category: Buttons
    description: A text link, also usable inside Navbar / Toolbar / Tabbar.
    docsUrl: https://konstaui.com/react/link
    snippet: <Link>Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: navbar
        type: boolean
        label: Navbar
      - name: toolbar
        type: boolean
        label: Toolbar
      - name: iconOnly
        type: boolean
        label: Icon Only
      - name: colors
        type: expression
        label: Colors

  - label: FAB
    tagName: Fab
    category: Buttons
    description: A floating action button anchored over the page.
    docsUrl: https://konstaui.com/react/fab
    snippet: <Fab className="fixed right-4 bottom-16" text="Add" />
    props:
      - name: text
        type: expression
        label: Text
      - name: icon
        type: expression
        label: Icon
      - name: textPosition
        type: string
        label: Text Position
        options:
          - { label: After, value: after }
          - { label: Before, value: before }
      - name: href
        type: string
        label: URL
      - name: colors
        type: expression
        label: Colors

  - label: Stepper
    tagName: Stepper
    category: Buttons
    description: A plus/minus stepper for incrementing a numeric value.
    docsUrl: https://konstaui.com/react/stepper
    snippet: <Stepper value={3} />
    props:
      - name: value
        type: expression
        label: Value
      - name: input
        type: boolean
        label: With Input
      - name: buttonsOnly
        type: boolean
        label: Buttons Only
      - name: rounded
        type: boolean
        label: Rounded
      - name: small
        type: boolean
        label: Small
      - name: large
        type: boolean
        label: Large
      - name: raised
        type: boolean
        label: Raised
      - name: outline
        type: boolean
        label: Outline
      - name: colors
        type: expression
        label: Colors

  - label: Segmented
    tagName: Segmented
    category: Buttons
    description: A segmented control container for SegmentedButton items.
    docsUrl: https://konstaui.com/react/segmented
    snippet: |
      <Segmented strong>
          <SegmentedButton active>A</SegmentedButton>
          <SegmentedButton>B</SegmentedButton>
        </Segmented>
    props:
      - name: children
        type: expression
        label: Items
      - name: strong
        type: boolean
        label: Strong
      - name: outline
        type: boolean
        label: Outline
      - name: raised
        type: boolean
        label: Raised
      - name: rounded
        type: boolean
        label: Rounded
      - name: colors
        type: expression
        label: Colors

  - label: Segmented Button
    tagName: SegmentedButton
    category: Buttons
    description: A single button within a Segmented control.
    docsUrl: https://konstaui.com/react/segmented
    snippet: |
      <Segmented strong>
          <SegmentedButton active>Selected</SegmentedButton>
          <SegmentedButton>Other</SegmentedButton>
        </Segmented>
    props:
      - name: children
        type: expression
        label: Label
      - name: active
        type: boolean
        label: Active
      - name: outline
        type: boolean
        label: Outline
      - name: strong
        type: boolean
        label: Strong
      - name: clear
        type: boolean
        label: Clear
      - name: rounded
        type: boolean
        label: Rounded

  # --- Form controls ---
  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A checkbox input styled for iOS / Material.
    docsUrl: https://konstaui.com/react/checkbox
    snippet: <Checkbox defaultChecked name="terms" />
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
      - name: name
        type: string
        label: Name
      - name: value
        type: expression
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  - label: Radio
    tagName: Radio
    category: Forms
    description: A radio input styled for iOS / Material.
    docsUrl: https://konstaui.com/react/radio
    snippet: <Radio defaultChecked name="plan" value="a" />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: name
        type: string
        label: Name
      - name: value
        type: expression
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  - label: Toggle
    tagName: Toggle
    category: Forms
    description: An on/off switch styled for iOS / Material.
    docsUrl: https://konstaui.com/react/toggle
    snippet: <Toggle defaultChecked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: name
        type: string
        label: Name
      - name: value
        type: expression
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  - label: Range
    tagName: Range
    category: Forms
    description: A slider input for selecting a value within a range.
    docsUrl: https://konstaui.com/react/range
    snippet: <Range defaultValue={40} min={0} max={100} step={1} />
    props:
      - name: value
        type: expression
        label: Value
      - name: defaultValue
        type: expression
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
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  - label: Searchbar
    tagName: Searchbar
    category: Forms
    description: A search input bar, usually placed in a Navbar subnavbar.
    docsUrl: https://konstaui.com/react/searchbar
    snippet: <Searchbar placeholder="Search" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: expression
        label: Value
      - name: disableButton
        type: boolean
        label: Disable Button
      - name: disableButtonText
        type: string
        label: Cancel Text
      - name: clearButton
        type: boolean
        label: Clear Button
      - name: colors
        type: expression
        label: Colors

  # --- Feedback & status ---
  - label: Badge
    tagName: Badge
    category: Feedback
    description: A small count or status badge.
    docsUrl: https://konstaui.com/react/badge
    snippet: <Badge>5</Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: small
        type: boolean
        label: Small
      - name: colors
        type: expression
        label: Colors

  - label: Chip
    tagName: Chip
    category: Feedback
    description: A compact chip / tag, optionally with media or delete button.
    docsUrl: https://konstaui.com/react/chip
    snippet: <Chip>Label</Chip>
    props:
      - name: children
        type: expression
        label: Label
      - name: media
        type: expression
        label: Media
      - name: deleteButton
        type: boolean
        label: Delete Button
      - name: outline
        type: boolean
        label: Outline
      - name: colors
        type: expression
        label: Colors

  - label: Icon
    tagName: Icon
    category: Feedback
    description: An icon wrapper that can carry a badge.
    docsUrl: https://konstaui.com/react/icon
    snippet: <Icon badge="5" material={<span>★</span>} ios={<span>★</span>} />
    props:
      - name: children
        type: expression
        label: Content
      - name: ios
        type: expression
        label: iOS Icon
      - name: material
        type: expression
        label: Material Icon
      - name: badge
        type: expression
        label: Badge
      - name: badgeColors
        type: expression
        label: Badge Colors

  - label: Preloader
    tagName: Preloader
    category: Feedback
    description: An indeterminate loading spinner.
    docsUrl: https://konstaui.com/react/preloader
    snippet: <Preloader />
    props:
      - name: size
        type: string
        label: Size
      - name: colors
        type: expression
        label: Colors

  - label: Progressbar
    tagName: Progressbar
    category: Feedback
    description: A determinate horizontal progress bar.
    docsUrl: https://konstaui.com/react/progressbar
    snippet: <Progressbar progress={0.6} />
    props:
      - name: progress
        type: number
        label: Progress
      - name: colors
        type: expression
        label: Colors

  # --- Breadcrumbs ---
  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    description: A breadcrumb trail of BreadcrumbsItem links.
    docsUrl: https://konstaui.com/react/breadcrumbs
    snippet: |
      <Breadcrumbs>
          <BreadcrumbsItem>Home</BreadcrumbsItem>
          <BreadcrumbsCollapsed />
          <BreadcrumbsItem active>Page</BreadcrumbsItem>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items

  - label: Breadcrumbs Item
    tagName: BreadcrumbsItem
    category: Navigation
    description: A single crumb within a Breadcrumbs trail.
    docsUrl: https://konstaui.com/react/breadcrumbs
    snippet: <BreadcrumbsItem active>Page</BreadcrumbsItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: active
        type: boolean
        label: Active
      - name: colors
        type: expression
        label: Colors

  - label: Breadcrumbs Collapsed
    tagName: BreadcrumbsCollapsed
    category: Navigation
    description: A collapsed-crumbs indicator (ellipsis) inside Breadcrumbs.
    docsUrl: https://konstaui.com/react/breadcrumbs
    snippet: <BreadcrumbsCollapsed />
    props:
      - name: children
        type: expression
        label: Content
      - name: colors
        type: expression
        label: Colors

  # --- Overlays ---
  - label: Dialog
    tagName: Dialog
    category: Overlays
    description: A modal dialog with title, content and action buttons.
    docsUrl: https://konstaui.com/react/dialog
    snippet: |
      <Dialog
          opened
          title="Dialog title"
          content="Dialog body content goes here."
          buttons={
            <>
              <DialogButton>Cancel</DialogButton>
              <DialogButton strong>OK</DialogButton>
            </>
          }
        />
    props:
      - name: opened
        type: boolean
        label: Opened
      - name: title
        type: expression
        label: Title
      - name: content
        type: expression
        label: Content
      - name: buttons
        type: expression
        label: Buttons
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: translucent
        type: boolean
        label: Translucent
      - name: colors
        type: expression
        label: Colors

  - label: Dialog Button
    tagName: DialogButton
    category: Overlays
    description: An action button rendered in a Dialog footer.
    docsUrl: https://konstaui.com/react/dialog
    snippet: <DialogButton strong>OK</DialogButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: strong
        type: boolean
        label: Strong
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  - label: Popup
    tagName: Popup
    category: Overlays
    description: A full-screen (or large) modal sheet that slides up.
    docsUrl: https://konstaui.com/react/popup
    snippet: |
      <Popup opened>
          <Page>
            <Navbar title="Popup" right={<Link navbar>Close</Link>} />
            <Block>Popup content.</Block>
          </Page>
        </Popup>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: size
        type: string
        label: Size
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: colors
        type: expression
        label: Colors

  - label: Popover
    tagName: Popover
    category: Overlays
    description: A floating panel anchored to a target element.
    docsUrl: https://konstaui.com/react/popover
    snippet: |
      <Popover opened>
          <List nested>
            <ListItem title="Action A" link />
            <ListItem title="Action B" link />
          </List>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: angle
        type: boolean
        label: Angle
      - name: size
        type: string
        label: Size
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: colors
        type: expression
        label: Colors

  - label: Sheet
    tagName: Sheet
    category: Overlays
    description: A bottom sheet that slides up from the edge of the screen.
    docsUrl: https://konstaui.com/react/sheet
    snippet: |
      <Sheet opened className="pb-safe w-full">
          <Toolbar top>
            <div className="left" />
            <div className="right">
              <Link toolbar>Done</Link>
            </div>
          </Toolbar>
          <Block>Sheet content.</Block>
        </Sheet>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: backdrop
        type: boolean
        label: Backdrop
      - name: colors
        type: expression
        label: Colors

  - label: Actions
    tagName: Actions
    category: Overlays
    description: An action sheet container of ActionsGroup blocks.
    docsUrl: https://konstaui.com/react/actions
    snippet: |
      <Actions opened>
          <ActionsGroup>
            <ActionsLabel>Choose an action</ActionsLabel>
            <ActionsButton>Share</ActionsButton>
            <ActionsButton>Edit</ActionsButton>
          </ActionsGroup>
          <ActionsGroup>
            <ActionsButton bold>Cancel</ActionsButton>
          </ActionsGroup>
        </Actions>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: backdrop
        type: boolean
        label: Backdrop

  - label: Actions Group
    tagName: ActionsGroup
    category: Overlays
    description: A grouped set of ActionsButton / ActionsLabel rows.
    docsUrl: https://konstaui.com/react/actions
    snippet: |
      <ActionsGroup>
          <ActionsLabel>Choose an action</ActionsLabel>
          <ActionsButton>Share</ActionsButton>
        </ActionsGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: dividers
        type: boolean
        label: Dividers

  - label: Actions Button
    tagName: ActionsButton
    category: Overlays
    description: A single button within an action sheet group.
    docsUrl: https://konstaui.com/react/actions
    snippet: <ActionsButton bold>Share</ActionsButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: bold
        type: boolean
        label: Bold
      - name: href
        type: string
        label: URL
      - name: colors
        type: expression
        label: Colors

  - label: Actions Label
    tagName: ActionsLabel
    category: Overlays
    description: A non-interactive label / title within an action sheet.
    docsUrl: https://konstaui.com/react/actions
    snippet: <ActionsLabel>Choose an action</ActionsLabel>
    props:
      - name: children
        type: expression
        label: Text
      - name: colors
        type: expression
        label: Colors

  - label: Toast
    tagName: Toast
    category: Overlays
    description: A transient message anchored to an edge of the screen.
    docsUrl: https://konstaui.com/react/toast
    snippet: |
      <Toast opened position="center" className="left-1/2 -translate-x-1/2 bottom-20">
          <div className="shrink">Saved.</div>
        </Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: opened
        type: boolean
        label: Opened
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: button
        type: expression
        label: Button
      - name: translucent
        type: boolean
        label: Translucent
      - name: colors
        type: expression
        label: Colors

  - label: Notification
    tagName: Notification
    category: Overlays
    description: A banner-style notification with title, text and icon.
    docsUrl: https://konstaui.com/react/notification
    snippet: |
      <Notification
          opened
          title="Statecraft"
          titleRightText="now"
          subtitle="New message"
          text="You have a new notification."
        />
    props:
      - name: opened
        type: boolean
        label: Opened
      - name: title
        type: expression
        label: Title
      - name: titleRightText
        type: expression
        label: Title Right Text
      - name: subtitle
        type: expression
        label: Subtitle
      - name: text
        type: expression
        label: Text
      - name: icon
        type: expression
        label: Icon
      - name: button
        type: boolean
        label: Close Button
      - name: translucent
        type: boolean
        label: Translucent
      - name: colors
        type: expression
        label: Colors

  # --- Messaging ---
  - label: Messages
    tagName: Messages
    category: Messaging
    description: A chat thread container of Message bubbles.
    docsUrl: https://konstaui.com/react/messages
    snippet: |
      <Messages>
          <MessagesTitle>Today</MessagesTitle>
          <Message type="received" text="Hi there!" />
          <Message type="sent" text="Hello!" />
        </Messages>
    props:
      - name: children
        type: expression
        label: Content
      - name: colors
        type: expression
        label: Colors

  - label: Message
    tagName: Message
    category: Messaging
    description: A single chat bubble, sent or received.
    docsUrl: https://konstaui.com/react/message
    snippet: <Message type="received" text="Hi there!" />
    props:
      - name: text
        type: expression
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Sent, value: sent }
          - { label: Received, value: received }
      - name: name
        type: expression
        label: Name
      - name: header
        type: expression
        label: Header
      - name: footer
        type: expression
        label: Footer
      - name: textHeader
        type: expression
        label: Text Header
      - name: textFooter
        type: expression
        label: Text Footer
      - name: avatar
        type: expression
        label: Avatar
      - name: colors
        type: expression
        label: Colors

  - label: Messages Title
    tagName: MessagesTitle
    category: Messaging
    description: A divider / date title within a Messages thread.
    docsUrl: https://konstaui.com/react/messages-title
    snippet: <MessagesTitle>Today</MessagesTitle>
    props:
      - name: children
        type: expression
        label: Content
      - name: colors
        type: expression
        label: Colors

  - label: Messagebar
    tagName: Messagebar
    category: Messaging
    description: A chat input bar with left/right slots, pinned to the bottom.
    docsUrl: https://konstaui.com/react/messagebar
    snippet: <Messagebar placeholder="Message" value="" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: expression
        label: Value
      - name: left
        type: expression
        label: Left
      - name: right
        type: expression
        label: Right
      - name: outline
        type: boolean
        label: Outline
      - name: disabled
        type: boolean
        label: Disabled
      - name: colors
        type: expression
        label: Colors

  # --- Data ---
  - label: Table
    tagName: Table
    category: Data
    description: A data table with header and body rows.
    docsUrl: https://konstaui.com/react/table
    snippet: |
      <Table>
          <TableHead>
            <TableRow header>
              <TableCell header>Name</TableCell>
              <TableCell header>Score</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            <TableRow>
              <TableCell>Alice</TableCell>
              <TableCell>92</TableCell>
            </TableRow>
            <TableRow>
              <TableCell>Bob</TableCell>
              <TableCell>87</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table Head
    tagName: TableHead
    category: Data
    description: The header section of a Table.
    docsUrl: https://konstaui.com/react/table
    snippet: |
      <TableHead>
          <TableRow header>
            <TableCell header>Name</TableCell>
          </TableRow>
        </TableHead>
    props:
      - name: children
        type: expression
        label: Rows

  - label: Table Body
    tagName: TableBody
    category: Data
    description: The body section of a Table.
    docsUrl: https://konstaui.com/react/table
    snippet: |
      <TableBody>
          <TableRow>
            <TableCell>Alice</TableCell>
          </TableRow>
        </TableBody>
    props:
      - name: children
        type: expression
        label: Rows

  - label: Table Row
    tagName: TableRow
    category: Data
    description: A row within a Table head or body.
    docsUrl: https://konstaui.com/react/table
    snippet: |
      <TableRow>
          <TableCell>Alice</TableCell>
          <TableCell>92</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Cells
      - name: header
        type: boolean
        label: Header Row

  - label: Table Cell
    tagName: TableCell
    category: Data
    description: A single cell within a Table row.
    docsUrl: https://konstaui.com/react/table
    snippet: <TableCell>Cell</TableCell>
    props:
      - name: children
        type: expression
        label: Content
      - name: header
        type: boolean
        label: Header Cell
      - name: colors
        type: expression
        label: Colors
`;
