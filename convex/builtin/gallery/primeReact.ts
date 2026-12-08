export const PRIME_REACT_YAML = `name: PrimeReact
# PrimeReact — 90+ components with themed CSS. We load the \`lara-light-indigo\`
# theme plus primeicons and the primereact base stylesheet. PrimeReactProvider
# supplies configuration context.
#
# Roster verified against the package's actual exports at the pinned v10.8.3.
# Corrections from the from-memory roster: ButtonGroup, Fluid, OverlayBadge and
# InlineMessage are not components in 10.8.3 (dropped); the menu/chart names are
# BreadCrumb and OrganizationChart (exact casing). StepperPanel ships only as a
# subpath, loaded via additionalModules. PrimeReact icon props are PrimeIcons
# class strings (e.g. "pi pi-check"), not JSX imports.
source:
  npm: "primereact"
  version: "10.8.3"

scope:
  - PrimeReactProvider
  # Buttons
  - Button
  - SplitButton
  - SpeedDial
  - ToggleButton
  # Editor
  - Editor
  - Inplace
  - InplaceDisplay
  - InplaceContent
  # Forms
  - InputText
  - InputTextarea
  - InputNumber
  - InputMask
  - Password
  - Dropdown
  - MultiSelect
  - CascadeSelect
  - TreeSelect
  - ListBox
  - SelectButton
  - Checkbox
  - TriStateCheckbox
  - RadioButton
  - InputSwitch
  - Slider
  - Rating
  - Knob
  - Calendar
  - Chips
  - AutoComplete
  - ColorPicker
  - FloatLabel
  - IconField
  # Containers
  - Card
  - Divider
  - Panel
  - Fieldset
  - Accordion
  - AccordionTab
  - TabView
  - TabPanel
  - Toolbar
  - Splitter
  - SplitterPanel
  - ScrollPanel
  - Stepper
  # Data
  - Avatar
  - AvatarGroup
  - DataTable
  - Column
  - ColumnGroup
  - DataView
  - OrderList
  - PickList
  - Tree
  - TreeTable
  - Timeline
  - OrganizationChart
  - Paginator
  - Carousel
  - Galleria
  - Image
  - VirtualScroller
  # Feedback
  - Tag
  - Chip
  - Badge
  - Message
  - Toast
  - ProgressBar
  - ProgressSpinner
  - Skeleton
  - MeterGroup
  - BlockUI
  - ScrollTop
  # Navigation
  - Menubar
  - Menu
  - TieredMenu
  - ContextMenu
  - PanelMenu
  - MegaMenu
  - BreadCrumb
  - Steps
  - TabMenu
  - Dock
  # Overlays
  - Dialog
  - Sidebar
  - ConfirmDialog
  - ConfirmPopup
  - OverlayPanel
  - Tooltip
  # File
  - FileUpload

scopeNamespace: Prime

# Stepper's panel child ships only as a subpath in 10.8.3, so we load it as a
# secondary module to expose StepperPanel in the same scope.
additionalModules:
  - npm: "primereact/stepperpanel"
    version: "10.8.3"
    scope: [StepperPanel]

stylesheets:
  - "https://esm.sh/primereact@10.8.3/resources/themes/lara-light-indigo/theme.css"
  - "https://esm.sh/primereact@10.8.3/resources/primereact.min.css"
  - "https://esm.sh/primeicons@7.0.0/primeicons.css"

providers:
  - import: PrimeReactProvider
    props: {}

tokens:
  colors:
    Primary: "#6366f1"
    Success: "#22c55e"
    Info: "#3b82f6"
    Warning: "#f59e0b"
    Danger: "#ef4444"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button label="Button" />
    props:
      - name: label
        type: string
        label: Label
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Check, value: pi pi-check }
          - { label: Plus, value: pi pi-plus }
          - { label: Search, value: pi pi-search }
          - { label: Trash, value: pi pi-trash }
          - { label: Download, value: pi pi-download }
      - name: severity
        type: string
        label: Severity
        options:
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Help, value: help }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: outlined
        type: boolean
        label: Outlined
      - name: text
        type: boolean
        label: Text
      - name: raised
        type: boolean
        label: Raised
      - name: rounded
        type: boolean
        label: Rounded
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: SplitButton
    tagName: SplitButton
    category: Buttons
    snippet: |
      <SplitButton label="Save" icon="pi pi-save" model={[{ label: 'Update', icon: 'pi pi-refresh' }, { label: 'Delete', icon: 'pi pi-trash' }]} />
    props:
      - name: label
        type: string
        label: Label
      - name: icon
        type: string
        label: Icon
      - name: model
        type: expression
        label: Model
      - name: severity
        type: string
        label: Severity
        options:
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Help, value: help }
          - { label: Danger, value: danger }
      - name: outlined
        type: boolean
        label: Outlined
      - name: text
        type: boolean
        label: Text
      - name: disabled
        type: boolean
        label: Disabled

  - label: SpeedDial
    tagName: SpeedDial
    category: Buttons
    snippet: |
      <div style={{ position: 'relative', height: '200px' }}>
          <SpeedDial model={[{ label: 'Add', icon: 'pi pi-plus' }, { label: 'Edit', icon: 'pi pi-pencil' }]} direction="up" />
        </div>
    props:
      - name: model
        type: expression
        label: Model
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Up, value: up }
          - { label: Down, value: down }
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Up left, value: up-left }
          - { label: Up right, value: up-right }
          - { label: Down left, value: down-left }
          - { label: Down right, value: down-right }
      - name: type
        type: string
        label: Type
        options:
          - { label: Linear, value: linear }
          - { label: Circle, value: circle }
          - { label: Semi circle, value: semi-circle }
          - { label: Quarter circle, value: quarter-circle }

  - label: ToggleButton
    tagName: ToggleButton
    category: Buttons
    snippet: <ToggleButton onLabel="On" offLabel="Off" onIcon="pi pi-check" offIcon="pi pi-times" />
    props:
      - name: onLabel
        type: string
        label: On Label
      - name: offLabel
        type: string
        label: Off Label
      - name: onIcon
        type: string
        label: On Icon
      - name: offIcon
        type: string
        label: Off Icon
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Editor ============================
  - label: Editor
    tagName: Editor
    category: Editor
    description: Quill-based rich text editor.
    snippet: |
      <Editor style={{ height: '200px' }} />
    props:
      - name: value
        type: string
        label: Value
      - name: readOnly
        type: boolean
        label: Read Only

  - label: Inplace
    tagName: Inplace
    category: Editor
    snippet: |
      <Inplace closable>
          <InplaceDisplay>Click to edit</InplaceDisplay>
          <InplaceContent>
            <InputText autoFocus />
          </InplaceContent>
        </Inplace>
    props:
      - name: children
        type: expression
        label: Content
      - name: closable
        type: boolean
        label: Closable

  # ============================ Forms ============================
  - label: InputText
    tagName: InputText
    category: Forms
    snippet: <InputText placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outlined, value: outlined }
          - { label: Filled, value: filled }
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputTextarea
    tagName: InputTextarea
    category: Forms
    snippet: <InputTextarea rows={5} cols={30} placeholder="Enter text" />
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
      - name: cols
        type: number
        label: Cols
      - name: autoResize
        type: boolean
        label: Auto Resize
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputNumber
    tagName: InputNumber
    category: Forms
    snippet: <InputNumber value={42} />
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
          - { label: Decimal, value: decimal }
          - { label: Currency, value: currency }
      - name: showButtons
        type: boolean
        label: Show Buttons
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputMask
    tagName: InputMask
    category: Forms
    snippet: <InputMask mask="99-999999" placeholder="99-999999" />
    props:
      - name: value
        type: string
        label: Value
      - name: mask
        type: string
        label: Mask
      - name: placeholder
        type: string
        label: Placeholder
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: Password
    tagName: Password
    category: Forms
    snippet: <Password placeholder="Password" toggleMask />
    props:
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: feedback
        type: boolean
        label: Feedback
      - name: toggleMask
        type: boolean
        label: Toggle Mask
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: Dropdown
    tagName: Dropdown
    category: Forms
    snippet: <Dropdown options={['New York', 'Paris', 'Tokyo']} placeholder="Select a city" />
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
      - name: filter
        type: boolean
        label: Filter
      - name: showClear
        type: boolean
        label: Show Clear
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: MultiSelect
    tagName: MultiSelect
    category: Forms
    snippet: <MultiSelect options={['New York', 'Paris', 'Tokyo']} placeholder="Select cities" />
    props:
      - name: value
        type: expression
        label: Value
      - name: options
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: display
        type: string
        label: Display
        options:
          - { label: Comma, value: comma }
          - { label: Chip, value: chip }
      - name: filter
        type: boolean
        label: Filter
      - name: disabled
        type: boolean
        label: Disabled

  - label: CascadeSelect
    tagName: CascadeSelect
    category: Forms
    snippet: <CascadeSelect options={[]} placeholder="Select" />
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

  - label: TreeSelect
    tagName: TreeSelect
    category: Forms
    snippet: <TreeSelect options={[]} placeholder="Select item" />
    props:
      - name: value
        type: expression
        label: Value
      - name: options
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
          - { label: Checkbox, value: checkbox }
      - name: disabled
        type: boolean
        label: Disabled

  - label: ListBox
    tagName: ListBox
    category: Forms
    snippet: <ListBox options={['New York', 'Paris', 'Tokyo']} />
    props:
      - name: value
        type: string
        label: Value
      - name: options
        type: expression
        label: Options
      - name: multiple
        type: boolean
        label: Multiple
      - name: filter
        type: boolean
        label: Filter

  - label: SelectButton
    tagName: SelectButton
    category: Forms
    snippet: <SelectButton options={['Off', 'On']} />
    props:
      - name: value
        type: string
        label: Value
      - name: options
        type: expression
        label: Options
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox checked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: TriStateCheckbox
    tagName: TriStateCheckbox
    category: Forms
    snippet: <TriStateCheckbox value={null} />
    props:
      - name: value
        type: expression
        label: Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioButton
    tagName: RadioButton
    category: Forms
    snippet: <RadioButton name="group" value="a" checked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: InputSwitch
    tagName: InputSwitch
    category: Forms
    snippet: <InputSwitch checked />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider value={50} />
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
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Rating
    tagName: Rating
    category: Forms
    snippet: <Rating value={3} />
    props:
      - name: value
        type: number
        label: Value
      - name: stars
        type: number
        label: Stars
      - name: cancel
        type: boolean
        label: Cancel
      - name: readOnly
        type: boolean
        label: Read Only
      - name: disabled
        type: boolean
        label: Disabled

  - label: Knob
    tagName: Knob
    category: Forms
    snippet: <Knob value={60} />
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
        type: number
        label: Size
      - name: showValue
        type: boolean
        label: Show Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: Calendar
    tagName: Calendar
    category: Forms
    snippet: <Calendar placeholder="Pick a date" showIcon />
    props:
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: showIcon
        type: boolean
        label: Show Icon
      - name: showTime
        type: boolean
        label: Show Time
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
          - { label: Range, value: range }
      - name: inline
        type: boolean
        label: Inline
      - name: disabled
        type: boolean
        label: Disabled

  - label: Chips
    tagName: Chips
    category: Forms
    snippet: <Chips placeholder="Add tags" />
    props:
      - name: value
        type: expression
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: max
        type: number
        label: Max
      - name: separator
        type: string
        label: Separator
      - name: disabled
        type: boolean
        label: Disabled

  - label: AutoComplete
    tagName: AutoComplete
    category: Forms
    snippet: <AutoComplete placeholder="Search" suggestions={[]} dropdown />
    props:
      - name: value
        type: string
        label: Value
      - name: suggestions
        type: expression
        label: Suggestions
      - name: placeholder
        type: string
        label: Placeholder
      - name: dropdown
        type: boolean
        label: Dropdown
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: ColorPicker
    tagName: ColorPicker
    category: Forms
    snippet: <ColorPicker value="6366f1" />
    props:
      - name: value
        type: string
        label: Value
      - name: format
        type: string
        label: Format
        options:
          - { label: Hex, value: hex }
          - { label: RGB, value: rgb }
          - { label: HSB, value: hsb }
      - name: inline
        type: boolean
        label: Inline
      - name: disabled
        type: boolean
        label: Disabled

  - label: FloatLabel
    tagName: FloatLabel
    category: Forms
    snippet: |
      <FloatLabel>
          <InputText id="username" />
          <label htmlFor="username">Username</label>
        </FloatLabel>
    props:
      - name: children
        type: expression
        label: Content

  - label: IconField
    tagName: IconField
    category: Forms
    snippet: |
      <IconField iconPosition="left">
          <InputText placeholder="Search" />
        </IconField>
    props:
      - name: children
        type: expression
        label: Content
      - name: iconPosition
        type: string
        label: Icon Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  # ============================ Containers ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card title="Title" subTitle="Subtitle">
          Card content
        </Card>
    props:
      - name: title
        type: string
        label: Title
      - name: subTitle
        type: string
        label: Subtitle
      - name: children
        type: expression
        label: Content
      - name: header
        type: expression
        label: Header
      - name: footer
        type: expression
        label: Footer

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: type
        type: string
        label: Type
        options:
          - { label: Solid, value: solid }
          - { label: Dashed, value: dashed }
          - { label: Dotted, value: dotted }

  - label: Panel
    tagName: Panel
    category: Containers
    snippet: |
      <Panel header="Panel header" toggleable>
          Panel content goes here.
        </Panel>
    props:
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: toggleable
        type: boolean
        label: Toggleable
      - name: collapsed
        type: boolean
        label: Collapsed

  - label: Fieldset
    tagName: Fieldset
    category: Containers
    snippet: |
      <Fieldset legend="Legend" toggleable>
          Fieldset content goes here.
        </Fieldset>
    props:
      - name: legend
        type: string
        label: Legend
      - name: children
        type: expression
        label: Content
      - name: toggleable
        type: boolean
        label: Toggleable
      - name: collapsed
        type: boolean
        label: Collapsed

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <Accordion activeIndex={0}>
          <AccordionTab header="Tab 1">Content one</AccordionTab>
          <AccordionTab header="Tab 2">Content two</AccordionTab>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: multiple
        type: boolean
        label: Multiple
      - name: activeIndex
        type: number
        label: Active Index

  - label: AccordionTab
    tagName: AccordionTab
    category: Containers
    snippet: <AccordionTab header="Tab">Content</AccordionTab>
    props:
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled

  - label: TabView
    tagName: TabView
    category: Containers
    snippet: |
      <TabView>
          <TabPanel header="Header I">Content I</TabPanel>
          <TabPanel header="Header II">Content II</TabPanel>
        </TabView>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: activeIndex
        type: number
        label: Active Index
      - name: scrollable
        type: boolean
        label: Scrollable

  - label: TabPanel
    tagName: TabPanel
    category: Containers
    snippet: <TabPanel header="Header">Content</TabPanel>
    props:
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: leftIcon
        type: string
        label: Left Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Toolbar
    tagName: Toolbar
    category: Containers
    snippet: |
      <Toolbar start={<Button label="New" icon="pi pi-plus" />} end={<Button label="Save" icon="pi pi-check" />} />
    props:
      - name: start
        type: expression
        label: Start
      - name: center
        type: expression
        label: Center
      - name: end
        type: expression
        label: End

  - label: Splitter
    tagName: Splitter
    category: Containers
    snippet: |
      <Splitter style={{ height: '160px' }}>
          <SplitterPanel>Panel 1</SplitterPanel>
          <SplitterPanel>Panel 2</SplitterPanel>
        </Splitter>
    props:
      - name: children
        type: expression
        label: Panels
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: ScrollPanel
    tagName: ScrollPanel
    category: Containers
    snippet: |
      <ScrollPanel style={{ width: '100%', height: '160px' }}>
          Scrollable content goes here.
        </ScrollPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: style
        type: expression
        label: Style

  - label: Stepper
    tagName: Stepper
    category: Containers
    snippet: |
      <Stepper orientation="horizontal">
          <StepperPanel header="Personal">Step one content</StepperPanel>
          <StepperPanel header="Review">Step two content</StepperPanel>
        </Stepper>
    props:
      - name: children
        type: expression
        label: Panels
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: linear
        type: boolean
        label: Linear

  # ============================ Data ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar label="D" shape="circle" />
    props:
      - name: label
        type: string
        label: Label
      - name: image
        type: string
        label: Image
      - name: icon
        type: string
        label: Icon
      - name: size
        type: string
        label: Size
        options:
          - { label: Normal, value: normal }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Square, value: square }
          - { label: Circle, value: circle }

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup>
          <Avatar label="A" shape="circle" />
          <Avatar label="B" shape="circle" />
          <Avatar label="C" shape="circle" />
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Avatars

  - label: DataTable
    tagName: DataTable
    category: Data
    description: Data-heavy table — this snippet is a minimal static example.
    snippet: |
      <DataTable value={[{ name: 'Apple', qty: 12 }, { name: 'Pear', qty: 8 }]} stripedRows>
          <Column field="name" header="Name" sortable />
          <Column field="qty" header="Qty" sortable />
        </DataTable>
    props:
      - name: value
        type: expression
        label: Value
      - name: paginator
        type: boolean
        label: Paginator
      - name: rows
        type: number
        label: Rows
      - name: stripedRows
        type: boolean
        label: Striped Rows
      - name: showGridlines
        type: boolean
        label: Show Gridlines
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Normal, value: normal }
          - { label: Large, value: large }
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
          - { label: Checkbox, value: checkbox }

  - label: Column
    tagName: Column
    category: Data
    snippet: <Column field="name" header="Name" sortable />
    props:
      - name: field
        type: string
        label: Field
      - name: header
        type: string
        label: Header
      - name: sortable
        type: boolean
        label: Sortable
      - name: filter
        type: boolean
        label: Filter

  - label: DataView
    tagName: DataView
    category: Data
    snippet: <DataView value={[]} layout="list" itemTemplate={(item) => <div>{item}</div>} />
    props:
      - name: value
        type: expression
        label: Value
      - name: layout
        type: string
        label: Layout
        options:
          - { label: List, value: list }
          - { label: Grid, value: grid }
      - name: paginator
        type: boolean
        label: Paginator
      - name: rows
        type: number
        label: Rows

  - label: OrderList
    tagName: OrderList
    category: Data
    snippet: <OrderList value={['One', 'Two', 'Three']} header="Reorder" itemTemplate={(item) => <div>{item}</div>} />
    props:
      - name: value
        type: expression
        label: Value
      - name: header
        type: string
        label: Header
      - name: dragdrop
        type: boolean
        label: Drag & Drop

  - label: PickList
    tagName: PickList
    category: Data
    snippet: <PickList source={['One', 'Two']} target={[]} sourceHeader="Available" targetHeader="Selected" itemTemplate={(item) => <div>{item}</div>} />
    props:
      - name: source
        type: expression
        label: Source
      - name: target
        type: expression
        label: Target
      - name: sourceHeader
        type: string
        label: Source Header
      - name: targetHeader
        type: string
        label: Target Header

  - label: Tree
    tagName: Tree
    category: Data
    snippet: |
      <Tree value={[{ key: '0', label: 'Root', children: [{ key: '0-0', label: 'Child' }] }]} />
    props:
      - name: value
        type: expression
        label: Value
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
          - { label: Checkbox, value: checkbox }
      - name: filter
        type: boolean
        label: Filter

  - label: TreeTable
    tagName: TreeTable
    category: Data
    snippet: |
      <TreeTable value={[]}>
          <Column field="name" header="Name" expander />
        </TreeTable>
    props:
      - name: value
        type: expression
        label: Value
      - name: paginator
        type: boolean
        label: Paginator
      - name: rows
        type: number
        label: Rows

  - label: Timeline
    tagName: Timeline
    category: Data
    snippet: <Timeline value={['Ordered', 'Processed', 'Shipped', 'Delivered']} content={(item) => item} />
    props:
      - name: value
        type: expression
        label: Value
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: align
        type: string
        label: Align
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Alternate, value: alternate }

  - label: OrganizationChart
    tagName: OrganizationChart
    category: Data
    snippet: |
      <OrganizationChart value={[{ label: 'CEO', children: [{ label: 'CTO' }, { label: 'CFO' }] }]} />
    props:
      - name: value
        type: expression
        label: Value
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: Paginator
    tagName: Paginator
    category: Data
    snippet: <Paginator first={0} rows={10} totalRecords={120} />
    props:
      - name: first
        type: number
        label: First
      - name: rows
        type: number
        label: Rows
      - name: totalRecords
        type: number
        label: Total Records

  - label: Carousel
    tagName: Carousel
    category: Data
    snippet: <Carousel value={['One', 'Two', 'Three']} numVisible={1} numScroll={1} itemTemplate={(item) => <div>{item}</div>} />
    props:
      - name: value
        type: expression
        label: Value
      - name: numVisible
        type: number
        label: Num Visible
      - name: numScroll
        type: number
        label: Num Scroll
      - name: circular
        type: boolean
        label: Circular

  - label: Galleria
    tagName: Galleria
    category: Data
    snippet: <Galleria value={[]} numVisible={5} item={(item) => <img src={item} alt="" />} />
    props:
      - name: value
        type: expression
        label: Value
      - name: numVisible
        type: number
        label: Num Visible
      - name: showThumbnails
        type: boolean
        label: Show Thumbnails
      - name: circular
        type: boolean
        label: Circular

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://picsum.photos/300/180" alt="Image" width="300" preview />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: width
        type: string
        label: Width
      - name: preview
        type: boolean
        label: Preview

  - label: VirtualScroller
    tagName: VirtualScroller
    category: Data
    snippet: |
      <VirtualScroller items={Array.from({ length: 1000 }).map((_, i) => 'Item ' + i)} itemSize={50} style={{ width: '100%', height: '200px' }} itemTemplate={(item) => <div style={{ height: '50px' }}>{item}</div>} />
    props:
      - name: items
        type: expression
        label: Items
      - name: itemSize
        type: number
        label: Item Size
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
          - { label: Both, value: both }

  # ============================ Feedback ============================
  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag value="New" severity="success" />
    props:
      - name: value
        type: string
        label: Value
      - name: severity
        type: string
        label: Severity
        options:
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Contrast, value: contrast }
      - name: icon
        type: string
        label: Icon
      - name: rounded
        type: boolean
        label: Rounded

  - label: Chip
    tagName: Chip
    category: Feedback
    snippet: <Chip label="Label" />
    props:
      - name: label
        type: string
        label: Label
      - name: icon
        type: string
        label: Icon
      - name: image
        type: string
        label: Image
      - name: removable
        type: boolean
        label: Removable

  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge value="8" severity="info" />
    props:
      - name: value
        type: string
        label: Value
      - name: severity
        type: string
        label: Severity
        options:
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Contrast, value: contrast }
      - name: size
        type: string
        label: Size
        options:
          - { label: Normal, value: normal }
          - { label: Large, value: large }
          - { label: XLarge, value: xlarge }

  - label: Message
    tagName: Message
    category: Feedback
    snippet: <Message severity="info" text="Info message" />
    props:
      - name: text
        type: string
        label: Text
      - name: severity
        type: string
        label: Severity
        options:
          - { label: Success, value: success }
          - { label: Info, value: info }
          - { label: Warn, value: warn }
          - { label: Error, value: error }
          - { label: Secondary, value: secondary }
          - { label: Contrast, value: contrast }
      - name: icon
        type: string
        label: Icon

  - label: Toast
    tagName: Toast
    category: Feedback
    description: Programmatic toast container — call .show() on a ref to display messages.
    snippet: <Toast position="top-right" />
    props:
      - name: position
        type: string
        label: Position
        options:
          - { label: Top right, value: top-right }
          - { label: Top left, value: top-left }
          - { label: Bottom right, value: bottom-right }
          - { label: Bottom left, value: bottom-left }
          - { label: Top center, value: top-center }
          - { label: Bottom center, value: bottom-center }
          - { label: Center, value: center }

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Determinate, value: determinate }
          - { label: Indeterminate, value: indeterminate }
      - name: showValue
        type: boolean
        label: Show Value

  - label: ProgressSpinner
    tagName: ProgressSpinner
    category: Feedback
    snippet: <ProgressSpinner />
    props:
      - name: strokeWidth
        type: string
        label: Stroke Width
      - name: animationDuration
        type: string
        label: Animation Duration

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton width="100%" height="2rem" />
    props:
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rectangle, value: rectangle }
          - { label: Circle, value: circle }
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height
      - name: borderRadius
        type: string
        label: Border Radius
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Wave, value: wave }
          - { label: None, value: none }

  - label: MeterGroup
    tagName: MeterGroup
    category: Feedback
    snippet: |
      <MeterGroup values={[{ label: 'Storage', value: 24, color: '#6366f1' }]} />
    props:
      - name: values
        type: expression
        label: Values
      - name: labelPosition
        type: string
        label: Label Position
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: labelOrientation
        type: string
        label: Label Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: BlockUI
    tagName: BlockUI
    category: Feedback
    snippet: |
      <BlockUI blocked>
          <Card title="Blocked card">Content behind the block.</Card>
        </BlockUI>
    props:
      - name: blocked
        type: boolean
        label: Blocked
      - name: children
        type: expression
        label: Content

  - label: ScrollTop
    tagName: ScrollTop
    category: Feedback
    snippet: <ScrollTop threshold={100} behavior="smooth" />
    props:
      - name: threshold
        type: number
        label: Threshold
      - name: behavior
        type: string
        label: Behavior
        options:
          - { label: Smooth, value: smooth }
          - { label: Auto, value: auto }

  # ============================ Navigation ============================
  - label: Menubar
    tagName: Menubar
    category: Navigation
    snippet: |
      <Menubar model={[{ label: 'Home', icon: 'pi pi-home' }, { label: 'Features' }, { label: 'Contact' }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: start
        type: expression
        label: Start
      - name: end
        type: expression
        label: End

  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu model={[{ label: 'New', icon: 'pi pi-plus' }, { label: 'Delete', icon: 'pi pi-trash' }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: popup
        type: boolean
        label: Popup

  - label: TieredMenu
    tagName: TieredMenu
    category: Navigation
    snippet: |
      <TieredMenu model={[{ label: 'File', items: [{ label: 'New' }, { label: 'Open' }] }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: popup
        type: boolean
        label: Popup

  - label: ContextMenu
    tagName: ContextMenu
    category: Navigation
    snippet: |
      <ContextMenu model={[{ label: 'Copy', icon: 'pi pi-copy' }, { label: 'Delete', icon: 'pi pi-trash' }]} />
    props:
      - name: model
        type: expression
        label: Model

  - label: PanelMenu
    tagName: PanelMenu
    category: Navigation
    snippet: |
      <PanelMenu model={[{ label: 'Files', icon: 'pi pi-folder', items: [{ label: 'Documents' }] }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: multiple
        type: boolean
        label: Multiple

  - label: MegaMenu
    tagName: MegaMenu
    category: Navigation
    snippet: |
      <MegaMenu model={[{ label: 'Furniture', items: [[{ label: 'Living Room', items: [{ label: 'Sofas' }] }]] }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: BreadCrumb
    tagName: BreadCrumb
    category: Navigation
    snippet: |
      <BreadCrumb model={[{ label: 'Computer' }, { label: 'Notebook' }]} home={{ icon: 'pi pi-home' }} />
    props:
      - name: model
        type: expression
        label: Model
      - name: home
        type: expression
        label: Home

  - label: Steps
    tagName: Steps
    category: Navigation
    snippet: |
      <Steps model={[{ label: 'Personal' }, { label: 'Seat' }, { label: 'Payment' }]} activeIndex={1} />
    props:
      - name: model
        type: expression
        label: Model
      - name: activeIndex
        type: number
        label: Active Index
      - name: readOnly
        type: boolean
        label: Read Only

  - label: TabMenu
    tagName: TabMenu
    category: Navigation
    snippet: |
      <TabMenu model={[{ label: 'Home', icon: 'pi pi-home' }, { label: 'Calendar', icon: 'pi pi-calendar' }]} />
    props:
      - name: model
        type: expression
        label: Model
      - name: activeIndex
        type: number
        label: Active Index

  - label: Dock
    tagName: Dock
    category: Navigation
    snippet: |
      <Dock model={[{ label: 'Finder', icon: () => <i className="pi pi-search" /> }]} position="bottom" />
    props:
      - name: model
        type: expression
        label: Model
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  # ============================ Overlays ============================
  - label: Dialog
    tagName: Dialog
    category: Overlays
    snippet: |
      <Dialog header="Dialog title" visible modal style={{ width: '24rem' }}>
          Dialog content goes here.
        </Dialog>
    props:
      - name: header
        type: string
        label: Header
      - name: children
        type: expression
        label: Content
      - name: visible
        type: boolean
        label: Visible
      - name: modal
        type: boolean
        label: Modal
      - name: maximizable
        type: boolean
        label: Maximizable
      - name: position
        type: string
        label: Position
        options:
          - { label: Center, value: center }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Sidebar
    tagName: Sidebar
    category: Overlays
    snippet: |
      <Sidebar visible position="right">
          Sidebar content goes here.
        </Sidebar>
    props:
      - name: children
        type: expression
        label: Content
      - name: visible
        type: boolean
        label: Visible
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: fullScreen
        type: boolean
        label: Full Screen

  - label: ConfirmDialog
    tagName: ConfirmDialog
    category: Overlays
    description: Programmatic confirmation dialog — invoke via confirmDialog().
    snippet: <ConfirmDialog visible header="Confirm" message="Are you sure?" icon="pi pi-exclamation-triangle" />
    props:
      - name: message
        type: string
        label: Message
      - name: header
        type: string
        label: Header
      - name: icon
        type: string
        label: Icon

  - label: ConfirmPopup
    tagName: ConfirmPopup
    category: Overlays
    description: Programmatic confirmation popup — invoke via confirmPopup().
    snippet: <ConfirmPopup visible message="Are you sure?" icon="pi pi-exclamation-triangle" />
    props:
      - name: message
        type: string
        label: Message
      - name: icon
        type: string
        label: Icon

  - label: OverlayPanel
    tagName: OverlayPanel
    category: Overlays
    description: Toggled via a ref's .toggle(event) from a trigger element.
    snippet: |
      <OverlayPanel dismissable>
          Overlay content goes here.
        </OverlayPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: dismissable
        type: boolean
        label: Dismissable

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    description: Attaches to elements matching the target selector via the title/data-pr-tooltip attribute.
    snippet: |
      <span>
          <Tooltip target=".tip" />
          <Button className="tip" label="Hover" data-pr-tooltip="Tooltip text" />
        </span>
    props:
      - name: target
        type: string
        label: Target
      - name: content
        type: string
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  # ============================ File ============================
  - label: FileUpload
    tagName: FileUpload
    category: File
    snippet: <FileUpload mode="basic" accept="image/*" maxFileSize={1000000} />
    props:
      - name: mode
        type: string
        label: Mode
        options:
          - { label: Advanced, value: advanced }
          - { label: Basic, value: basic }
      - name: accept
        type: string
        label: Accept
      - name: maxFileSize
        type: number
        label: Max File Size
      - name: multiple
        type: boolean
        label: Multiple
      - name: auto
        type: boolean
        label: Auto
`;
