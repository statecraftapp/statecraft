export const REACT_SPECTRUM_YAML = `name: Adobe Spectrum
# Adobe's React Spectrum — cross-platform design system implementation.
# Heavy peer graph; the resolver may need a deps pin on @react-aria/*
# if esm.sh resolves a wrong sibling version. The Provider wraps the
# preview in the defaultTheme.
#
# Roster verified against the package's actual exports at the pinned v3.40.0.
# Correction from the from-memory roster: there is no standalone \`Label\`
# component in React Spectrum (labels are built into the field components), so
# it is dropped. Collection components (Menu, ListBox, Tabs, TableView, …) use
# the render-children \`Item\` pattern; date/color components render uncontrolled
# here to avoid a hard @internationalized/date dependency.
source:
  npm: "@adobe/react-spectrum"
  version: "3.40.0"

scope:
  - Provider
  - defaultTheme
  # Buttons
  - Button
  - ActionButton
  - ToggleButton
  - LogicButton
  - ActionGroup
  - ButtonGroup
  # Forms
  - TextField
  - TextArea
  - Picker
  - Checkbox
  - Switch
  - Slider
  - ComboBox
  - SearchField
  - NumberField
  - CheckboxGroup
  - RadioGroup
  - Radio
  - RangeSlider
  - ColorField
  - ColorSlider
  - ColorWheel
  - ColorArea
  - DateField
  - DatePicker
  - DateRangePicker
  - TimeField
  - Calendar
  - RangeCalendar
  - Form
  # Collections
  - MenuTrigger
  - Menu
  - Item
  - Section
  - ActionMenu
  - ListBox
  - TagGroup
  - Tabs
  - TabList
  - TabPanels
  - TableView
  - TableHeader
  - TableBody
  - Column
  - Row
  - Cell
  - ListView
  - TreeView
  - TreeViewItem
  - TreeViewItemContent
  - Breadcrumbs
  # Layout / Containers
  - View
  - Well
  - Divider
  - Flex
  - Grid
  - Content
  - Header
  - Footer
  - DialogTrigger
  - Dialog
  - DialogContainer
  - AlertDialog
  - Tooltip
  - TooltipTrigger
  - ContextualHelp
  - Accordion
  - Disclosure
  - DisclosureTitle
  - DisclosurePanel
  # Status & feedback
  - StatusLight
  - Badge
  - ProgressBar
  - ProgressCircle
  - Meter
  - InlineAlert
  # Content / data
  - Heading
  - Text
  - Keyboard
  - Image
  - Avatar
  - IllustratedMessage
  - Link

scopeNamespace: Spectrum

themeModes:
  - light
  - dark

providers:
  - import: Provider
    props:
      theme:
        $ref: defaultTheme
      colorScheme:
        $mode:
          light: light
          dark: dark

tokens:
  colors:
    Accent: "#2680eb"
    Positive: "#268e6c"
    Notice: "#e68619"
    Negative: "#e34850"
    Gray: "#6e6e6e"
  spacing:
    size-50: "4px"
    size-100: "8px"
    size-150: "12px"
    size-200: "16px"
    size-300: "24px"
    size-400: "32px"
    size-500: "40px"
    size-600: "48px"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button variant="accent">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Accent, value: accent }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Negative, value: negative }
      - name: style
        type: string
        label: Style
        options:
          - { label: Fill, value: fill }
          - { label: Outline, value: outline }
      - name: staticColor
        type: string
        label: Static Color
        options:
          - { label: White, value: white }
          - { label: Black, value: black }
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isPending
        type: boolean
        label: Pending

  - label: ActionButton
    tagName: ActionButton
    category: Buttons
    snippet: <ActionButton>Action</ActionButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: isQuiet
        type: boolean
        label: Quiet
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: staticColor
        type: string
        label: Static Color
        options:
          - { label: White, value: white }
          - { label: Black, value: black }

  - label: ToggleButton
    tagName: ToggleButton
    category: Buttons
    snippet: <ToggleButton>Pin</ToggleButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: isSelected
        type: boolean
        label: Selected
      - name: isEmphasized
        type: boolean
        label: Emphasized
      - name: isQuiet
        type: boolean
        label: Quiet
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: LogicButton
    tagName: LogicButton
    category: Buttons
    snippet: <LogicButton variant="and">and</LogicButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: And, value: and }
          - { label: Or, value: or }

  - label: ActionGroup
    tagName: ActionGroup
    category: Buttons
    snippet: |
      <ActionGroup>
          <Item key="edit">Edit</Item>
          <Item key="copy">Copy</Item>
          <Item key="delete">Delete</Item>
        </ActionGroup>
    props:
      - name: children
        type: expression
        label: Items
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: density
        type: string
        label: Density
        options:
          - { label: Regular, value: regular }
          - { label: Compact, value: compact }
      - name: isQuiet
        type: boolean
        label: Quiet
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button variant="secondary">Cancel</Button>
          <Button variant="accent">Save</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  # ============================ Forms ============================
  - label: TextField
    tagName: TextField
    category: Forms
    snippet: <TextField label="Name" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: description
        type: string
        label: Description
      - name: validationState
        type: string
        label: Validation State
        options:
          - { label: Valid, value: valid }
          - { label: Invalid, value: invalid }
      - name: isRequired
        type: boolean
        label: Required
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: TextArea
    tagName: TextArea
    category: Forms
    snippet: <TextArea label="Description" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: validationState
        type: string
        label: Validation State
        options:
          - { label: Valid, value: valid }
          - { label: Invalid, value: invalid }
      - name: isRequired
        type: boolean
        label: Required
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Picker
    tagName: Picker
    category: Forms
    snippet: |
      <Picker label="Choose" placeholder="Select an option">
          <Item key="a">Option A</Item>
          <Item key="b">Option B</Item>
        </Picker>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Items
      - name: placeholder
        type: string
        label: Placeholder
      - name: selectedKey
        type: string
        label: Selected Key
      - name: isRequired
        type: boolean
        label: Required
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: ComboBox
    tagName: ComboBox
    category: Forms
    snippet: |
      <ComboBox label="Choose" placeholder="Select or type">
          <Item key="a">Option A</Item>
          <Item key="b">Option B</Item>
        </ComboBox>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Items
      - name: placeholder
        type: string
        label: Placeholder
      - name: allowsCustomValue
        type: boolean
        label: Allows Custom Value
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: SearchField
    tagName: SearchField
    category: Forms
    snippet: <SearchField label="Search" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: NumberField
    tagName: NumberField
    category: Forms
    snippet: <NumberField label="Quantity" defaultValue={10} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: number
        label: Value
      - name: minValue
        type: number
        label: Min Value
      - name: maxValue
        type: number
        label: Max Value
      - name: step
        type: number
        label: Step
      - name: formatOptions
        type: expression
        label: Format Options

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox>Accept terms</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: isSelected
        type: boolean
        label: Selected
      - name: isIndeterminate
        type: boolean
        label: Indeterminate
      - name: isEmphasized
        type: boolean
        label: Emphasized
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    snippet: |
      <CheckboxGroup label="Preferences">
          <Checkbox value="a">Option A</Checkbox>
          <Checkbox value="b">Option B</Checkbox>
        </CheckboxGroup>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Checkboxes
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: isEmphasized
        type: boolean
        label: Emphasized

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup label="Choose one">
          <Radio value="a">Option A</Radio>
          <Radio value="b">Option B</Radio>
        </RadioGroup>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Radios
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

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
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch>Enabled</Switch>
    props:
      - name: children
        type: expression
        label: Label
      - name: isSelected
        type: boolean
        label: Selected
      - name: isEmphasized
        type: boolean
        label: Emphasized
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider label="Value" defaultValue={40} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: number
        label: Value
      - name: minValue
        type: number
        label: Min Value
      - name: maxValue
        type: number
        label: Max Value
      - name: step
        type: number
        label: Step
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    snippet: |
      <RangeSlider label="Range" defaultValue={{ start: 20, end: 60 }} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: expression
        label: Value
      - name: minValue
        type: number
        label: Min Value
      - name: maxValue
        type: number
        label: Max Value
      - name: step
        type: number
        label: Step

  - label: ColorField
    tagName: ColorField
    category: Forms
    snippet: <ColorField label="Color" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value

  - label: ColorSlider
    tagName: ColorSlider
    category: Forms
    snippet: <ColorSlider channel="hue" defaultValue="hsl(30, 100%, 50%)" />
    props:
      - name: channel
        type: string
        label: Channel
        options:
          - { label: Hue, value: hue }
          - { label: Saturation, value: saturation }
          - { label: Lightness, value: lightness }
          - { label: Alpha, value: alpha }
      - name: value
        type: string
        label: Value

  - label: ColorWheel
    tagName: ColorWheel
    category: Forms
    snippet: <ColorWheel defaultValue="hsl(30, 100%, 50%)" />
    props:
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size

  - label: ColorArea
    tagName: ColorArea
    category: Forms
    snippet: <ColorArea defaultValue="hsl(30, 100%, 50%)" xChannel="saturation" yChannel="lightness" />
    props:
      - name: value
        type: string
        label: Value
      - name: xChannel
        type: string
        label: X Channel
      - name: yChannel
        type: string
        label: Y Channel

  - label: DateField
    tagName: DateField
    category: Forms
    snippet: <DateField label="Date" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: expression
        label: Value
      - name: granularity
        type: string
        label: Granularity
        options:
          - { label: Day, value: day }
          - { label: Hour, value: hour }
          - { label: Minute, value: minute }
          - { label: Second, value: second }

  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: <DatePicker label="Date" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: expression
        label: Value
      - name: granularity
        type: string
        label: Granularity
        options:
          - { label: Day, value: day }
          - { label: Hour, value: hour }
          - { label: Minute, value: minute }
          - { label: Second, value: second }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DateRangePicker
    tagName: DateRangePicker
    category: Forms
    snippet: <DateRangePicker label="Date range" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: expression
        label: Value
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: TimeField
    tagName: TimeField
    category: Forms
    snippet: <TimeField label="Time" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: expression
        label: Value
      - name: granularity
        type: string
        label: Granularity
        options:
          - { label: Hour, value: hour }
          - { label: Minute, value: minute }
          - { label: Second, value: second }

  - label: Calendar
    tagName: Calendar
    category: Forms
    snippet: <Calendar aria-label="Event date" />
    props:
      - name: value
        type: expression
        label: Value
      - name: minValue
        type: expression
        label: Min Value
      - name: maxValue
        type: expression
        label: Max Value

  - label: RangeCalendar
    tagName: RangeCalendar
    category: Forms
    snippet: <RangeCalendar aria-label="Trip dates" />
    props:
      - name: value
        type: expression
        label: Value

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form>
          <TextField label="Name" />
          <TextField label="Email" />
          <Button variant="accent" type="submit">Submit</Button>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: validationBehavior
        type: string
        label: Validation Behavior
        options:
          - { label: Aria, value: aria }
          - { label: Native, value: native }
      - name: isRequired
        type: boolean
        label: Required
      - name: isDisabled
        type: boolean
        label: Disabled

  # ============================ Collections ============================
  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <MenuTrigger>
          <ActionButton>Edit</ActionButton>
          <Menu>
            <Item key="cut">Cut</Item>
            <Item key="copy">Copy</Item>
            <Item key="paste">Paste</Item>
          </Menu>
        </MenuTrigger>
    props:
      - name: children
        type: expression
        label: Items
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: Item
    tagName: Item
    category: Navigation
    description: Collection child used by Menu / ListBox / Picker / Tabs / Breadcrumbs / ActionGroup.
    snippet: <Item key="item">Item</Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: key
        type: string
        label: Key
      - name: textValue
        type: string
        label: Text Value

  - label: ActionMenu
    tagName: ActionMenu
    category: Navigation
    snippet: |
      <ActionMenu>
          <Item key="edit">Edit</Item>
          <Item key="delete">Delete</Item>
        </ActionMenu>
    props:
      - name: children
        type: expression
        label: Items
      - name: isQuiet
        type: boolean
        label: Quiet

  - label: ListBox
    tagName: ListBox
    category: Navigation
    snippet: |
      <ListBox aria-label="Options" width="size-2400" selectionMode="single">
          <Item key="a">Option A</Item>
          <Item key="b">Option B</Item>
          <Item key="c">Option C</Item>
        </ListBox>
    props:
      - name: children
        type: expression
        label: Items
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: TagGroup
    tagName: TagGroup
    category: Navigation
    snippet: |
      <TagGroup aria-label="Categories">
          <Item key="news">News</Item>
          <Item key="travel">Travel</Item>
          <Item key="sports">Sports</Item>
        </TagGroup>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Tags
      - name: actionLabel
        type: string
        label: Action Label
      - name: maxRows
        type: number
        label: Max Rows

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs aria-label="History">
          <TabList>
            <Item key="t1">Tab 1</Item>
            <Item key="t2">Tab 2</Item>
          </TabList>
          <TabPanels>
            <Item key="t1">Content one</Item>
            <Item key="t2">Content two</Item>
          </TabPanels>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: density
        type: string
        label: Density
        options:
          - { label: Regular, value: regular }
          - { label: Compact, value: compact }
      - name: isQuiet
        type: boolean
        label: Quiet
      - name: isEmphasized
        type: boolean
        label: Emphasized

  - label: TableView
    tagName: TableView
    category: Data
    description: Data-heavy table — this snippet is a minimal static example.
    snippet: |
      <TableView aria-label="Example" selectionMode="multiple">
          <TableHeader>
            <Column>Name</Column>
            <Column>Type</Column>
          </TableHeader>
          <TableBody>
            <Row key="1">
              <Cell>Games</Cell>
              <Cell>File folder</Cell>
            </Row>
            <Row key="2">
              <Cell>Program Files</Cell>
              <Cell>File folder</Cell>
            </Row>
          </TableBody>
        </TableView>
    props:
      - name: children
        type: expression
        label: Content
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: density
        type: string
        label: Density
        options:
          - { label: Compact, value: compact }
          - { label: Regular, value: regular }
          - { label: Spacious, value: spacious }
      - name: overflowMode
        type: string
        label: Overflow Mode
        options:
          - { label: Wrap, value: wrap }
          - { label: Truncate, value: truncate }

  - label: ListView
    tagName: ListView
    category: Data
    snippet: |
      <ListView aria-label="List" selectionMode="multiple" width="size-3000">
          <Item key="a">Item A</Item>
          <Item key="b">Item B</Item>
          <Item key="c">Item C</Item>
        </ListView>
    props:
      - name: children
        type: expression
        label: Items
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: density
        type: string
        label: Density
        options:
          - { label: Compact, value: compact }
          - { label: Regular, value: regular }
          - { label: Spacious, value: spacious }

  - label: TreeView
    tagName: TreeView
    category: Data
    snippet: |
      <TreeView aria-label="Files" selectionMode="single" width="size-3000">
          <TreeViewItem id="documents" textValue="Documents">
            <TreeViewItemContent>Documents</TreeViewItemContent>
          </TreeViewItem>
          <TreeViewItem id="photos" textValue="Photos">
            <TreeViewItemContent>Photos</TreeViewItemContent>
          </TreeViewItem>
        </TreeView>
    props:
      - name: children
        type: expression
        label: Items
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <Item key="home">Home</Item>
          <Item key="trendy">Trendy</Item>
          <Item key="march">March 2024</Item>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: S }
          - { label: Medium, value: M }
          - { label: Large, value: L }
      - name: isMultiline
        type: boolean
        label: Multiline
      - name: showRoot
        type: boolean
        label: Show Root

  # ============================ Layout / Containers ============================
  - label: View
    tagName: View
    category: Containers
    snippet: |
      <View backgroundColor="gray-100" padding="size-200" borderRadius="medium">
          View content
        </View>
    props:
      - name: children
        type: expression
        label: Content
      - name: backgroundColor
        type: token
        tokenKind: color
        label: Background Color
      - name: padding
        type: token
        tokenKind: spacing
        label: Padding
      - name: borderRadius
        type: token
        tokenKind: radii
        label: Border Radius
      - name: borderWidth
        type: token
        tokenKind: borderWidth
        label: Border Width
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height

  - label: Flex
    tagName: Flex
    category: Containers
    snippet: |
      <Flex direction="row" gap="size-100" alignItems="center">
          <Button variant="accent">One</Button>
          <Button variant="secondary">Two</Button>
        </Flex>
    props:
      - name: children
        type: expression
        label: Content
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: column }
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: justifyContent
        type: string
        label: Justify Content
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Space between, value: space-between }
      - name: alignItems
        type: string
        label: Align Items
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Stretch, value: stretch }
      - name: wrap
        type: boolean
        label: Wrap

  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
      <Grid columns={['1fr', '1fr']} gap="size-100">
          <View backgroundColor="gray-100" padding="size-100">Left</View>
          <View backgroundColor="gray-200" padding="size-100">Right</View>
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
        type: token
        tokenKind: spacing
        label: Gap
      - name: areas
        type: expression
        label: Areas

  - label: Content
    tagName: Content
    category: Containers
    snippet: <Content><Text>Content slot</Text></Content>
    props:
      - name: children
        type: expression
        label: Content

  - label: Header
    tagName: Header
    category: Containers
    snippet: <Header><Text>Header slot</Text></Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: Footer
    tagName: Footer
    category: Containers
    snippet: <Footer><Text>Footer slot</Text></Footer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Well
    tagName: Well
    category: Containers
    snippet: <Well>Well content goes here.</Well>
    props:
      - name: children
        type: expression
        label: Content
      - name: role
        type: string
        label: Role

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: S }
          - { label: Medium, value: M }
          - { label: Large, value: L }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: DialogTrigger
    tagName: DialogTrigger
    category: Overlays
    snippet: |
      <DialogTrigger type="modal">
          <ActionButton>Open dialog</ActionButton>
          <Dialog>
            <Heading>Dialog title</Heading>
            <Divider />
            <Content><Text>Dialog content goes here.</Text></Content>
          </Dialog>
        </DialogTrigger>
    props:
      - name: children
        type: expression
        label: Content
      - name: type
        type: string
        label: Type
        options:
          - { label: Modal, value: modal }
          - { label: Popover, value: popover }
          - { label: Tray, value: tray }
          - { label: Fullscreen, value: fullscreen }

  - label: AlertDialog
    tagName: AlertDialog
    category: Overlays
    snippet: |
      <AlertDialog variant="confirmation" title="Confirm" primaryActionLabel="Confirm" cancelLabel="Cancel">
          Are you sure you want to continue?
        </AlertDialog>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Confirmation, value: confirmation }
          - { label: Information, value: information }
          - { label: Destructive, value: destructive }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
      - name: primaryActionLabel
        type: string
        label: Primary Action Label

  - label: TooltipTrigger
    tagName: TooltipTrigger
    category: Overlays
    snippet: |
      <TooltipTrigger>
          <ActionButton>Hover me</ActionButton>
          <Tooltip>Helpful tooltip text</Tooltip>
        </TooltipTrigger>
    props:
      - name: children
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
      - name: delay
        type: number
        label: Delay

  - label: ContextualHelp
    tagName: ContextualHelp
    category: Overlays
    snippet: |
      <ContextualHelp variant="info">
          <Heading>Need help?</Heading>
          <Content><Text>This is some helpful information.</Text></Content>
        </ContextualHelp>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Info, value: info }
          - { label: Help, value: help }
      - name: children
        type: expression
        label: Content

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <Accordion>
          <Disclosure id="one">
            <DisclosureTitle>Section one</DisclosureTitle>
            <DisclosurePanel>Panel one content</DisclosurePanel>
          </Disclosure>
          <Disclosure id="two">
            <DisclosureTitle>Section two</DisclosureTitle>
            <DisclosurePanel>Panel two content</DisclosurePanel>
          </Disclosure>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Disclosures

  - label: Disclosure
    tagName: Disclosure
    category: Containers
    snippet: |
      <Disclosure>
          <DisclosureTitle>Section title</DisclosureTitle>
          <DisclosurePanel>Panel content goes here.</DisclosurePanel>
        </Disclosure>
    props:
      - name: children
        type: expression
        label: Content
      - name: isExpanded
        type: boolean
        label: Expanded

  # ============================ Status & feedback ============================
  - label: StatusLight
    tagName: StatusLight
    category: Feedback
    snippet: <StatusLight variant="positive">Active</StatusLight>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Neutral, value: neutral }
          - { label: Celery, value: celery }
          - { label: Yellow, value: yellow }
          - { label: Fuchsia, value: fuchsia }
          - { label: Indigo, value: indigo }
          - { label: Seafoam, value: seafoam }
          - { label: Chartreuse, value: chartreuse }
          - { label: Magenta, value: magenta }
          - { label: Purple, value: purple }
          - { label: Positive, value: positive }
          - { label: Notice, value: notice }
          - { label: Negative, value: negative }
          - { label: Info, value: info }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge variant="positive">Approved</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Neutral, value: neutral }
          - { label: Positive, value: positive }
          - { label: Info, value: info }
          - { label: Negative, value: negative }
          - { label: Yellow, value: yellow }
          - { label: Fuchsia, value: fuchsia }
          - { label: Indigo, value: indigo }
          - { label: Seafoam, value: seafoam }
          - { label: Magenta, value: magenta }
          - { label: Purple, value: purple }

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar label="Loading…" value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: label
        type: string
        label: Label
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: S }
          - { label: Large, value: L }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Over background, value: overBackground }
      - name: isIndeterminate
        type: boolean
        label: Indeterminate

  - label: ProgressCircle
    tagName: ProgressCircle
    category: Feedback
    snippet: <ProgressCircle aria-label="Loading…" value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: S }
          - { label: Medium, value: M }
          - { label: Large, value: L }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Over background, value: overBackground }
      - name: isIndeterminate
        type: boolean
        label: Indeterminate

  - label: Meter
    tagName: Meter
    category: Feedback
    snippet: <Meter label="Storage space" value={70} variant="positive" />
    props:
      - name: value
        type: number
        label: Value
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Informative, value: informative }
          - { label: Positive, value: positive }
          - { label: Notice, value: notice }
          - { label: Critical, value: critical }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: S }
          - { label: Large, value: L }

  - label: InlineAlert
    tagName: InlineAlert
    category: Feedback
    snippet: |
      <InlineAlert variant="positive">
          <Heading>Saved</Heading>
          <Content>Your changes have been saved.</Content>
        </InlineAlert>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Neutral, value: neutral }
          - { label: Info, value: info }
          - { label: Positive, value: positive }
          - { label: Notice, value: notice }
          - { label: Negative, value: negative }
      - name: title
        type: string
        label: Title

  # ============================ Content / data ============================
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
      - name: UNSAFE_className
        type: string
        label: Class Name

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: slot
        type: string
        label: Slot

  - label: Keyboard
    tagName: Keyboard
    category: Text
    snippet: <Keyboard>⌘V</Keyboard>
    props:
      - name: children
        type: expression
        label: Text

  - label: Link
    tagName: Link
    category: Text
    snippet: <Link>Visit the docs</Link>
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
          - { label: Over background, value: overBackground }
      - name: isQuiet
        type: boolean
        label: Quiet

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://picsum.photos/320/180" alt="Image" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: objectFit
        type: string
        label: Object Fit
        options:
          - { label: Contain, value: contain }
          - { label: Cover, value: cover }
          - { label: Fill, value: fill }
          - { label: None, value: none }

  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar src="https://i.imgur.com/kJOwAdv.png" alt="Avatar" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: size
        type: number
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: IllustratedMessage
    tagName: IllustratedMessage
    category: Data
    snippet: |
      <IllustratedMessage>
          <Heading>No results</Heading>
          <Content>Try another search term.</Content>
        </IllustratedMessage>
    props:
      - name: children
        type: expression
        label: Content
`;
