export const BASE_WEB_YAML = `name: Base Web
# Uber's Base Web. Uses Styletron as its CSS-in-JS runtime — we declare
# \`styleCache: styletron\` so the resolver creates a Styletron Client with
# container pointed at the iframe head, then wraps the preview in a
# StyletronProvider. No styles leak into the host document.
#
# Base Web ships NO root barrel for its components — only the providers/themes
# live on the package root; every component is published under its own subpath
# (baseui/button, baseui/input, …). So the source scope carries the providers
# and each component group is loaded as an additionalModule from its subpath.
# (The previous config pinned a non-existent 14.2.0 and put components on the
# root scope where they don't exist — both fixed here against the latest stable
# 18.1.0.) Correction from the from-memory roster: the rating component export
# is StarRating (there is no plain "Rating").
source:
  npm: "baseui"
  version: "18.1.0"

styleCache:
  kind: styletron

scope:
  - BaseProvider
  - LightTheme
  - DarkTheme

scopeNamespace: BaseWeb

additionalModules:
  - { npm: "baseui/button", version: "18.1.0", scope: [Button] }
  - { npm: "baseui/button-group", version: "18.1.0", scope: [ButtonGroup] }
  - { npm: "baseui/input", version: "18.1.0", scope: [Input] }
  - { npm: "baseui/textarea", version: "18.1.0", scope: [Textarea] }
  - { npm: "baseui/checkbox", version: "18.1.0", scope: [Checkbox] }
  - { npm: "baseui/slider", version: "18.1.0", scope: [Slider] }
  - { npm: "baseui/select", version: "18.1.0", scope: [Select] }
  - { npm: "baseui/radio", version: "18.1.0", scope: [Radio, RadioGroup] }
  - { npm: "baseui/form-control", version: "18.1.0", scope: [FormControl] }
  - { npm: "baseui/datepicker", version: "18.1.0", scope: [DatePicker] }
  - { npm: "baseui/timepicker", version: "18.1.0", scope: [TimePicker] }
  - { npm: "baseui/file-uploader", version: "18.1.0", scope: [FileUploader] }
  - { npm: "baseui/pin-code", version: "18.1.0", scope: [PinCode] }
  - { npm: "baseui/combobox", version: "18.1.0", scope: [Combobox] }
  - { npm: "baseui/menu", version: "18.1.0", scope: [Menu, StatefulMenu] }
  - { npm: "baseui/tree-view", version: "18.1.0", scope: [TreeView] }
  - { npm: "baseui/card", version: "18.1.0", scope: [Card] }
  - { npm: "baseui/block", version: "18.1.0", scope: [Block] }
  - { npm: "baseui/flex-grid", version: "18.1.0", scope: [FlexGrid, FlexGridItem] }
  - { npm: "baseui/accordion", version: "18.1.0", scope: [Accordion, Panel] }
  - { npm: "baseui/drawer", version: "18.1.0", scope: [Drawer] }
  - { npm: "baseui/modal", version: "18.1.0", scope: [Modal, ModalHeader, ModalBody, ModalFooter, ModalButton] }
  - { npm: "baseui/popover", version: "18.1.0", scope: [Popover, StatefulPopover] }
  - { npm: "baseui/tag", version: "18.1.0", scope: [Tag] }
  - { npm: "baseui/notification", version: "18.1.0", scope: [Notification] }
  - { npm: "baseui/spinner", version: "18.1.0", scope: [Spinner] }
  - { npm: "baseui/toast", version: "18.1.0", scope: [Toast] }
  - { npm: "baseui/progress-bar", version: "18.1.0", scope: [ProgressBar] }
  - { npm: "baseui/progress-steps", version: "18.1.0", scope: [ProgressSteps, Step, NumberedStep] }
  - { npm: "baseui/skeleton", version: "18.1.0", scope: [Skeleton] }
  - { npm: "baseui/banner", version: "18.1.0", scope: [Banner] }
  - { npm: "baseui/avatar", version: "18.1.0", scope: [Avatar] }
  - { npm: "baseui/badge", version: "18.1.0", scope: [Badge] }
  - { npm: "baseui/table", version: "18.1.0", scope: [Table] }
  - { npm: "baseui/data-table", version: "18.1.0", scope: [DataTable] }
  - { npm: "baseui/list", version: "18.1.0", scope: [ListItem, ListItemLabel] }
  - { npm: "baseui/rating", version: "18.1.0", scope: [StarRating] }
  - { npm: "baseui/tabs-motion", version: "18.1.0", scope: [Tabs, Tab] }
  - { npm: "baseui/pagination", version: "18.1.0", scope: [Pagination] }
  - { npm: "baseui/header-navigation", version: "18.1.0", scope: [HeaderNavigation] }
  - { npm: "baseui/breadcrumbs", version: "18.1.0", scope: [Breadcrumbs] }
  - { npm: "baseui/app-nav-bar", version: "18.1.0", scope: [AppNavBar] }
  - { npm: "baseui/link", version: "18.1.0", scope: [StyledLink] }
  - { npm: "baseui/typography", version: "18.1.0", scope: [DisplayLarge, HeadingXLarge, HeadingMedium, LabelMedium, LabelSmall, ParagraphMedium, ParagraphSmall, MonoLabelMedium] }

themeModes:
  - light
  - dark

providers:
  - import: BaseProvider
    props:
      theme:
        $mode:
          light:
            $ref: LightTheme
          dark:
            $ref: DarkTheme

tokens:
  colors:
    Primary: "#276EF1"
    Positive: "#05944F"
    Negative: "#E11900"
    Warning: "#FFC043"
  spacing:
    scale100: "4px"
    scale300: "8px"
    scale500: "12px"
    scale600: "16px"
    scale700: "20px"
    scale800: "24px"
    scale900: "32px"
    scale1000: "40px"
    scale1200: "48px"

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
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Tertiary, value: tertiary }
          - { label: Minimal, value: minimal }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Default, value: default }
          - { label: Round, value: round }
          - { label: Pill, value: pill }
          - { label: Circle, value: circle }
          - { label: Square, value: square }
      - name: disabled
        type: boolean
        label: Disabled
      - name: isLoading
        type: boolean
        label: Loading
      - name: startEnhancer
        type: expression
        label: Start Enhancer
      - name: endEnhancer
        type: expression
        label: End Enhancer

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
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Checkbox, value: checkbox }
          - { label: Radio, value: radio }
      - name: selected
        type: expression
        label: Selected
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }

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
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Number, value: number }
          - { label: Email, value: email }
      - name: disabled
        type: boolean
        label: Disabled
      - name: error
        type: boolean
        label: Error
      - name: positive
        type: boolean
        label: Positive
      - name: clearable
        type: boolean
        label: Clearable
      - name: startEnhancer
        type: expression
        label: Start Enhancer
      - name: endEnhancer
        type: expression
        label: End Enhancer

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled
      - name: error
        type: boolean
        label: Error
      - name: rows
        type: number
        label: Rows
      - name: resize
        type: string
        label: Resize
        options:
          - { label: None, value: none }
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
          - { label: Both, value: both }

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
      - name: checkmarkType
        type: string
        label: Checkmark Type
        options:
          - { label: Default, value: default }
          - { label: Toggle, value: toggle }
      - name: labelPlacement
        type: string
        label: Label Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider value={[40]} min={0} max={100} />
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
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select options={[{ id: 'a', label: 'Option A' }, { id: 'b', label: 'Option B' }]} placeholder="Select an option" />
    props:
      - name: options
        type: expression
        label: Options
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: multi
        type: boolean
        label: Multi
      - name: searchable
        type: boolean
        label: Searchable
      - name: clearable
        type: boolean
        label: Clearable
      - name: disabled
        type: boolean
        label: Disabled
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup value="1">
          <Radio value="1">Option 1</Radio>
          <Radio value="2">Option 2</Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Radios
      - name: value
        type: string
        label: Value
      - name: align
        type: string
        label: Align
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="1">Option</Radio>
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

  - label: FormControl
    tagName: FormControl
    category: Forms
    snippet: |
      <FormControl label="Email" caption="We never share it.">
          <Input placeholder="you@example.com" />
        </FormControl>
    props:
      - name: children
        type: expression
        label: Control
      - name: label
        type: expression
        label: Label
      - name: caption
        type: expression
        label: Caption
      - name: error
        type: expression
        label: Error

  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: <DatePicker placeholder="YYYY/MM/DD" />
    props:
      - name: value
        type: expression
        label: Value
      - name: range
        type: boolean
        label: Range
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled

  - label: TimePicker
    tagName: TimePicker
    category: Forms
    snippet: <TimePicker />
    props:
      - name: value
        type: expression
        label: Value
      - name: format
        type: string
        label: Format
        options:
          - { label: "12 hour", value: "12" }
          - { label: "24 hour", value: "24" }
      - name: disabled
        type: boolean
        label: Disabled

  - label: FileUploader
    tagName: FileUploader
    category: Forms
    snippet: <FileUploader />
    props:
      - name: accept
        type: string
        label: Accept
      - name: multiple
        type: boolean
        label: Multiple
      - name: errorMessage
        type: string
        label: Error Message

  - label: PinCode
    tagName: PinCode
    category: Forms
    snippet: <PinCode values={['', '', '', '']} />
    props:
      - name: values
        type: expression
        label: Values
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }
      - name: masked
        type: boolean
        label: Masked

  - label: Combobox
    tagName: Combobox
    category: Forms
    snippet: |
      <Combobox options={[{ label: 'Apple' }, { label: 'Banana' }]} mapOptionToString={(o) => o.label} placeholder="Search fruit" />
    props:
      - name: value
        type: string
        label: Value
      - name: options
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Pickers / Menus ============================
  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu items={[{ label: 'Item One' }, { label: 'Item Two' }, { label: 'Item Three' }]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Compact, value: compact }
          - { label: Default, value: default }
      - name: onItemSelect
        type: expression
        label: On Item Select

  - label: StatefulMenu
    tagName: StatefulMenu
    category: Navigation
    snippet: |
      <StatefulMenu items={[{ label: 'Item One' }, { label: 'Item Two' }]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Compact, value: compact }
          - { label: Default, value: default }

  - label: TreeView
    tagName: TreeView
    category: Navigation
    snippet: |
      <TreeView data={[{ id: 1, label: 'Root', children: [{ id: 2, label: 'Child' }] }]} />
    props:
      - name: data
        type: expression
        label: Data
      - name: indentGuides
        type: boolean
        label: Indent Guides
      - name: singleExpanded
        type: boolean
        label: Single Expanded

  # ============================ Containers ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card title="Card title">
          Card body content.
        </Card>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: headerImage
        type: string
        label: Header Image
      - name: hasThumbnail
        type: boolean
        label: Has Thumbnail

  - label: Block
    tagName: Block
    category: Containers
    snippet: |
      <Block padding="scale600" backgroundColor="primary50">
          Block content
        </Block>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: token
        tokenKind: spacing
        label: Padding
      - name: backgroundColor
        type: color
        label: Background Color
      - name: color
        type: color
        label: Color
      - name: font
        type: string
        label: Font

  - label: FlexGrid
    tagName: FlexGrid
    category: Containers
    snippet: |
      <FlexGrid flexGridColumnCount={2} flexGridColumnGap="scale800" flexGridRowGap="scale800">
          <FlexGridItem>One</FlexGridItem>
          <FlexGridItem>Two</FlexGridItem>
        </FlexGrid>
    props:
      - name: children
        type: expression
        label: Items
      - name: flexGridColumnCount
        type: number
        label: Column Count
      - name: flexGridColumnGap
        type: token
        tokenKind: spacing
        label: Column Gap
      - name: flexGridRowGap
        type: token
        tokenKind: spacing
        label: Row Gap

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <Accordion>
          <Panel title="Section 1">Panel one content</Panel>
          <Panel title="Section 2">Panel two content</Panel>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Panels
      - name: accordion
        type: boolean
        label: Accordion

  - label: Panel
    tagName: Panel
    category: Containers
    snippet: <Panel title="Section">Panel content</Panel>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: expanded
        type: boolean
        label: Expanded

  - label: Drawer
    tagName: Drawer
    category: Containers
    snippet: |
      <Drawer isOpen anchor="right" onClose={() => {}}>
          Drawer content goes here.
        </Drawer>
    props:
      - name: isOpen
        type: boolean
        label: Open
      - name: anchor
        type: string
        label: Anchor
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: default }
          - { label: Full, value: full }
          - { label: Auto, value: auto }
      - name: children
        type: expression
        label: Content

  - label: Modal
    tagName: Modal
    category: Containers
    snippet: |
      <Modal isOpen onClose={() => {}}>
          <ModalHeader>Modal title</ModalHeader>
          <ModalBody>Modal content goes here.</ModalBody>
          <ModalFooter>
            <ModalButton>Okay</ModalButton>
          </ModalFooter>
        </Modal>
    props:
      - name: isOpen
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: default }
          - { label: Full, value: full }
          - { label: Auto, value: auto }
      - name: role
        type: string
        label: Role
        options:
          - { label: Dialog, value: dialog }
          - { label: Alert dialog, value: alertdialog }
      - name: children
        type: expression
        label: Content

  - label: Popover
    tagName: Popover
    category: Containers
    snippet: |
      <Popover isOpen placement="bottom" content={() => <div style={{ padding: 16 }}>Popover content</div>}>
          <Button>Anchor</Button>
        </Popover>
    props:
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
          - { label: Auto, value: auto }
      - name: triggerType
        type: string
        label: Trigger Type
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }
      - name: children
        type: expression
        label: Anchor

  # ============================ Feedback ============================
  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag>Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Outlined, value: outlined }
          - { label: Light, value: light }
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Neutral, value: neutral }
          - { label: Primary, value: primary }
          - { label: Accent, value: accent }
          - { label: Positive, value: positive }
          - { label: Warning, value: warning }
          - { label: Negative, value: negative }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: closeable
        type: boolean
        label: Closeable
      - name: disabled
        type: boolean
        label: Disabled

  - label: Notification
    tagName: Notification
    category: Feedback
    snippet: <Notification kind="info">Notice</Notification>
    props:
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Info, value: info }
          - { label: Positive, value: positive }
          - { label: Warning, value: warning }
          - { label: Negative, value: negative }
      - name: closeable
        type: boolean
        label: Closeable

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: $size
        type: string
        label: Size
      - name: $color
        type: color
        label: Color
      - name: $borderWidth
        type: string
        label: Border Width

  - label: Toast
    tagName: Toast
    category: Feedback
    snippet: <Toast kind="positive">Changes saved</Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Info, value: info }
          - { label: Positive, value: positive }
          - { label: Warning, value: warning }
          - { label: Negative, value: negative }
      - name: autoHideDuration
        type: number
        label: Auto Hide Duration

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: successValue
        type: number
        label: Success Value
      - name: showLabel
        type: boolean
        label: Show Label
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: infinite
        type: boolean
        label: Infinite

  - label: ProgressSteps
    tagName: ProgressSteps
    category: Feedback
    snippet: |
      <ProgressSteps current={1}>
          <Step title="Create account">Step one content</Step>
          <Step title="Verify">Step two content</Step>
          <Step title="Done">Step three content</Step>
        </ProgressSteps>
    props:
      - name: current
        type: number
        label: Current
      - name: children
        type: expression
        label: Steps

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton rows={3} width="100%" height="40px" animation />
    props:
      - name: rows
        type: number
        label: Rows
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height
      - name: animation
        type: boolean
        label: Animation

  - label: Banner
    tagName: Banner
    category: Feedback
    snippet: <Banner title="Heads up">Important information goes here.</Banner>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Info, value: info }
          - { label: Positive, value: positive }
          - { label: Warning, value: warning }
          - { label: Negative, value: negative }
      - name: hierarchy
        type: string
        label: Hierarchy
        options:
          - { label: High, value: high }
          - { label: Low, value: low }
      - name: action
        type: expression
        label: Action

  # ============================ Data ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="Dom White" size="scale1000" />
    props:
      - name: name
        type: string
        label: Name
      - name: src
        type: string
        label: Image
      - name: size
        type: string
        label: Size

  - label: Badge
    tagName: Badge
    category: Data
    snippet: <Badge content="New" />
    props:
      - name: content
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Accent, value: accent }
          - { label: Positive, value: positive }
          - { label: Negative, value: negative }
          - { label: Warning, value: warning }
      - name: hierarchy
        type: string
        label: Hierarchy
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Pill, value: pill }
          - { label: Rectangle, value: rectangle }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top left, value: topLeft }
          - { label: Top right, value: topRight }
          - { label: Bottom left, value: bottomLeft }
          - { label: Bottom right, value: bottomRight }

  - label: Table
    tagName: Table
    category: Data
    snippet: <Table columns={['Name', 'Role']} data={[['Dom White', 'Designer'], ['Ada Lovelace', 'Engineer']]} />
    props:
      - name: columns
        type: expression
        label: Columns
      - name: data
        type: expression
        label: Data
      - name: horizontalScrollWidth
        type: string
        label: Horizontal Scroll Width

  - label: DataTable
    tagName: DataTable
    category: Data
    description: Data-heavy virtualized grid — render inside a sized container.
    snippet: |
      <div style={{ height: 320 }}>
          <DataTable columns={[]} rows={[]} />
        </div>
    props:
      - name: columns
        type: expression
        label: Columns
      - name: rows
        type: expression
        label: Rows
      - name: filterable
        type: boolean
        label: Filterable
      - name: searchable
        type: boolean
        label: Searchable

  - label: ListItem
    tagName: ListItem
    category: Data
    snippet: |
      <ListItem>
          <ListItemLabel>List item label</ListItemLabel>
        </ListItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: artwork
        type: expression
        label: Artwork
      - name: endEnhancer
        type: expression
        label: End Enhancer
      - name: sublist
        type: boolean
        label: Sublist

  - label: StarRating
    tagName: StarRating
    category: Data
    snippet: <StarRating value={3} numItems={5} />
    props:
      - name: value
        type: number
        label: Value
      - name: numItems
        type: number
        label: Num Items
      - name: size
        type: number
        label: Size
      - name: readOnly
        type: boolean
        label: Read Only

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs activeKey="0">
          <Tab title="Tab 1">Content one</Tab>
          <Tab title="Tab 2">Content two</Tab>
        </Tabs>
    props:
      - name: activeKey
        type: string
        label: Active Key
      - name: children
        type: expression
        label: Tabs
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: fill
        type: string
        label: Fill
        options:
          - { label: Intrinsic, value: intrinsic }
          - { label: Fixed, value: fixed }
      - name: activateOnFocus
        type: boolean
        label: Activate On Focus

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab title="Tab">Tab content</Tab>
    props:
      - name: title
        type: expression
        label: Title
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination numPages={10} currentPage={1} />
    props:
      - name: numPages
        type: number
        label: Num Pages
      - name: currentPage
        type: number
        label: Current Page
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Compact, value: compact }
          - { label: Default, value: default }
          - { label: Large, value: large }

  - label: HeaderNavigation
    tagName: HeaderNavigation
    category: Navigation
    snippet: |
      <HeaderNavigation>
          <StyledLink href="#">Home</StyledLink>
          <StyledLink href="#">Features</StyledLink>
        </HeaderNavigation>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <StyledLink href="#">Parent</StyledLink>
          <StyledLink href="#">Sub-Parent</StyledLink>
          <span>Current</span>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: showTrailingSeparator
        type: boolean
        label: Show Trailing Separator

  - label: AppNavBar
    tagName: AppNavBar
    category: Navigation
    snippet: |
      <AppNavBar title="Statecraft" mainItems={[{ label: 'Dashboard' }, { label: 'Reports' }]} />
    props:
      - name: title
        type: string
        label: Title
      - name: mainItems
        type: expression
        label: Main Items
      - name: userItems
        type: expression
        label: User Items

  - label: StyledLink
    tagName: StyledLink
    category: Navigation
    snippet: <StyledLink href="#">Link</StyledLink>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: animateUnderline
        type: boolean
        label: Animate Underline

  # ============================ Typography ============================
  - label: DisplayLarge
    tagName: DisplayLarge
    category: Text
    snippet: <DisplayLarge>Display</DisplayLarge>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: HeadingXLarge
    tagName: HeadingXLarge
    category: Text
    snippet: <HeadingXLarge>Heading XL</HeadingXLarge>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: HeadingMedium
    tagName: HeadingMedium
    category: Text
    snippet: <HeadingMedium>Heading M</HeadingMedium>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: LabelMedium
    tagName: LabelMedium
    category: Text
    snippet: <LabelMedium>Label M</LabelMedium>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: LabelSmall
    tagName: LabelSmall
    category: Text
    snippet: <LabelSmall>Label S</LabelSmall>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: ParagraphMedium
    tagName: ParagraphMedium
    category: Text
    snippet: <ParagraphMedium>Paragraph M</ParagraphMedium>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: ParagraphSmall
    tagName: ParagraphSmall
    category: Text
    snippet: <ParagraphSmall>Paragraph S</ParagraphSmall>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: color
        label: Color

  - label: MonoLabelMedium
    tagName: MonoLabelMedium
    category: Text
    snippet: <MonoLabelMedium>Mono label</MonoLabelMedium>
    props:
      - name: children
        type: expression
        label: Text
`;
