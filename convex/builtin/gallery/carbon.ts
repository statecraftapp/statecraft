export const CARBON_YAML = `name: Carbon Design
# IBM Carbon Design — enterprise React components. Needs the @carbon/styles CSS;
# the rest loads from @carbon/react. Icons come from @carbon/icons-react, loaded
# as an additionalModule under the \`Icons\` namespace (renderIcon props take an
# icon *component*, e.g. renderIcon={Icons.Add}).
#
# Roster verified against the package's actual exports at the pinned v1.71.1.
# Correction from the from-memory roster: the structured-list root export is
# StructuredListWrapper (with StructuredListHead/Body/Row/Cell sub-parts), not
# "StructuredList". Carbon inputs use labelText/titleText/legendText (not label).
source:
  npm: "@carbon/react"
  version: "1.71.1"

scope:
  # Buttons
  - Button
  - IconButton
  - ButtonSet
  - CopyButton
  # Layout / Text
  - Heading
  - Section
  - Stack
  - Grid
  - Column
  - FlexGrid
  - Link
  # Forms
  - TextInput
  - PasswordInput
  - TextArea
  - NumberInput
  - Select
  - SelectItem
  - Dropdown
  - MultiSelect
  - ComboBox
  - Checkbox
  - RadioButton
  - RadioButtonGroup
  - Toggle
  - Slider
  - FileUploader
  - FormGroup
  - DatePicker
  - DatePickerInput
  - TimePicker
  - Search
  # Containers
  - Tile
  - ClickableTile
  - ExpandableTile
  - SelectableTile
  - Accordion
  - AccordionItem
  - ContainedList
  - ContainedListItem
  # Feedback
  - Tag
  - DismissibleTag
  - InlineNotification
  - ToastNotification
  - ActionableNotification
  - Callout
  - Loading
  - ProgressBar
  - InlineLoading
  - Tooltip
  - DefinitionTooltip
  - Toggletip
  - ToggletipButton
  - ToggletipContent
  - SkeletonText
  - SkeletonPlaceholder
  # Data
  - DataTable
  - Table
  - TableHead
  - TableHeader
  - TableBody
  - TableRow
  - TableCell
  - TableContainer
  - StructuredListWrapper
  - StructuredListHead
  - StructuredListBody
  - StructuredListRow
  - StructuredListCell
  - Pagination
  - TreeView
  - TreeNode
  # Navigation
  - Tabs
  - TabList
  - Tab
  - TabPanels
  - TabPanel
  - Breadcrumb
  - BreadcrumbItem
  - Header
  - HeaderName
  - HeaderNavigation
  - HeaderMenuItem
  - SideNav
  - SideNavItems
  - SideNavLink
  - OverflowMenu
  - OverflowMenuItem
  - ContentSwitcher
  - Switch
  # Overlays
  - Modal
  - ComposedModal
  - ModalHeader
  - ModalBody
  - ModalFooter
  - Popover
  - PopoverContent

scopeNamespace: Carbon

additionalModules:
  - npm: "@carbon/icons-react"
    version: "11.82.0"
    scopeNamespace: Icons

stylesheets:
  - "https://esm.sh/@carbon/styles@1.71.0/css/styles.css"

tokens:
  colors:
    Blue: "#0f62fe"
    Green: "#24a148"
    Red: "#da1e28"
    Yellow: "#f1c21b"
    Purple: "#8a3ffc"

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
          - { label: Ghost, value: ghost }
          - { label: Danger, value: danger }
          - { label: Danger tertiary, value: danger--tertiary }
          - { label: Danger ghost, value: danger--ghost }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }
          - { label: 2XL, value: 2xl }
      - name: renderIcon
        type: icon
        iconSource: Icons
        iconNames: [Add, Edit, TrashCan, Download, ArrowRight, Save, Search]
        label: Icon
      - name: hasIconOnly
        type: boolean
        label: Icon Only
      - name: disabled
        type: boolean
        label: Disabled

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: |
      <IconButton label="Add" kind="ghost">
          <Icons.Add />
        </IconButton>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Icon
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Tertiary, value: tertiary }
          - { label: Ghost, value: ghost }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: ButtonSet
    tagName: ButtonSet
    category: Buttons
    snippet: |
      <ButtonSet>
          <Button kind="secondary">Cancel</Button>
          <Button kind="primary">Save</Button>
        </ButtonSet>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: stacked
        type: boolean
        label: Stacked

  - label: CopyButton
    tagName: CopyButton
    category: Buttons
    snippet: <CopyButton feedback="Copied!" />
    props:
      - name: feedback
        type: string
        label: Feedback
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  # ============================ Layout / Text ============================
  - label: Heading
    tagName: Heading
    category: Text
    description: Semantic heading whose level is set by the surrounding Section.
    snippet: |
      <Section>
          <Heading>Heading</Heading>
        </Section>
    props:
      - name: children
        type: expression
        label: Text

  - label: Section
    tagName: Section
    category: Text
    snippet: |
      <Section level={2}>
          <Heading>Section heading</Heading>
        </Section>
    props:
      - name: children
        type: expression
        label: Content
      - name: level
        type: number
        label: Level

  - label: Stack
    tagName: Stack
    category: Text
    snippet: |
      <Stack gap={4}>
          <div>One</div>
          <div>Two</div>
        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: number
        label: Gap
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Grid
    tagName: Grid
    category: Text
    snippet: |
      <Grid>
          <Column sm={2} md={4} lg={8}>Left</Column>
          <Column sm={2} md={4} lg={8}>Right</Column>
        </Grid>
    props:
      - name: children
        type: expression
        label: Columns
      - name: condensed
        type: boolean
        label: Condensed
      - name: narrow
        type: boolean
        label: Narrow
      - name: fullWidth
        type: boolean
        label: Full Width

  - label: Column
    tagName: Column
    category: Text
    snippet: <Column sm={2} md={4} lg={8}>Column</Column>
    props:
      - name: children
        type: expression
        label: Content
      - name: sm
        type: number
        label: Small Span
      - name: md
        type: number
        label: Medium Span
      - name: lg
        type: number
        label: Large Span

  - label: FlexGrid
    tagName: FlexGrid
    category: Text
    snippet: |
      <FlexGrid>
          <Column>Content</Column>
        </FlexGrid>
    props:
      - name: children
        type: expression
        label: Content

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
        label: URL
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: inline
        type: boolean
        label: Inline
      - name: visited
        type: boolean
        label: Visited
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Forms ============================
  - label: TextInput
    tagName: TextInput
    category: Forms
    snippet: <TextInput id="ex" labelText="Label" placeholder="Enter value" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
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
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: invalid
        type: boolean
        label: Invalid
      - name: warn
        type: boolean
        label: Warn
      - name: disabled
        type: boolean
        label: Disabled

  - label: PasswordInput
    tagName: PasswordInput
    category: Forms
    snippet: <PasswordInput id="pw" labelText="Password" placeholder="Enter password" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: TextArea
    tagName: TextArea
    category: Forms
    snippet: <TextArea id="ta" labelText="Description" placeholder="Enter text" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: rows
        type: number
        label: Rows
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: NumberInput
    tagName: NumberInput
    category: Forms
    snippet: <NumberInput id="num" label="Quantity" value={10} min={0} max={100} />
    props:
      - name: id
        type: string
        label: Id
      - name: label
        type: string
        label: Label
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
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select id="s" labelText="Choose">
          <SelectItem value="" text="Choose an option" />
          <SelectItem value="a" text="Option A" />
          <SelectItem value="b" text="Option B" />
        </Select>
    props:
      - name: children
        type: expression
        label: Items
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: invalid
        type: boolean
        label: Invalid
      - name: disabled
        type: boolean
        label: Disabled

  - label: SelectItem
    tagName: SelectItem
    category: Forms
    snippet: <SelectItem value="a" text="Option A" />
    props:
      - name: text
        type: string
        label: Text
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: Dropdown
    tagName: Dropdown
    category: Forms
    snippet: <Dropdown id="d" titleText="Choose" label="Select an option" items={['Option A', 'Option B', 'Option C']} />
    props:
      - name: id
        type: string
        label: Id
      - name: titleText
        type: string
        label: Title
      - name: label
        type: string
        label: Label
      - name: items
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Inline, value: inline }
      - name: disabled
        type: boolean
        label: Disabled

  - label: MultiSelect
    tagName: MultiSelect
    category: Forms
    snippet: <MultiSelect id="ms" titleText="Choose" label="Select options" items={['Option A', 'Option B', 'Option C']} />
    props:
      - name: id
        type: string
        label: Id
      - name: titleText
        type: string
        label: Title
      - name: label
        type: string
        label: Label
      - name: items
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: filterable
        type: boolean
        label: Filterable
      - name: disabled
        type: boolean
        label: Disabled

  - label: ComboBox
    tagName: ComboBox
    category: Forms
    snippet: <ComboBox id="cb" titleText="Choose" placeholder="Filter..." items={['Option A', 'Option B', 'Option C']} />
    props:
      - name: id
        type: string
        label: Id
      - name: titleText
        type: string
        label: Title
      - name: placeholder
        type: string
        label: Placeholder
      - name: items
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox id="c" labelText="Accept terms" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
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

  - label: RadioButton
    tagName: RadioButton
    category: Forms
    snippet: <RadioButton labelText="Option" value="a" id="r-a" />
    props:
      - name: labelText
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioButtonGroup
    tagName: RadioButtonGroup
    category: Forms
    snippet: |
      <RadioButtonGroup name="group" legendText="Choose one" defaultSelected="a">
          <RadioButton labelText="Option A" value="a" id="ra" />
          <RadioButton labelText="Option B" value="b" id="rb" />
        </RadioButtonGroup>
    props:
      - name: children
        type: expression
        label: Radios
      - name: legendText
        type: string
        label: Legend
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Toggle
    tagName: Toggle
    category: Forms
    snippet: <Toggle id="t" labelText="Enable" labelA="Off" labelB="On" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
      - name: labelA
        type: string
        label: Label (Off)
      - name: labelB
        type: string
        label: Label (On)
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
      - name: toggled
        type: boolean
        label: Toggled
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider id="sl" labelText="Value" min={0} max={100} value={40} />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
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
      - name: hideTextInput
        type: boolean
        label: Hide Text Input
      - name: disabled
        type: boolean
        label: Disabled

  - label: FileUploader
    tagName: FileUploader
    category: Forms
    snippet: <FileUploader labelTitle="Upload" labelDescription="Max file size is 500kb." buttonLabel="Add file" accept={['.jpg', '.png']} />
    props:
      - name: labelTitle
        type: string
        label: Label Title
      - name: labelDescription
        type: string
        label: Label Description
      - name: buttonLabel
        type: string
        label: Button Label
      - name: accept
        type: expression
        label: Accept
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: FormGroup
    tagName: FormGroup
    category: Forms
    snippet: |
      <FormGroup legendText="Contact details">
          <TextInput id="fg-name" labelText="Name" />
        </FormGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: legendText
        type: string
        label: Legend

  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: |
      <DatePicker datePickerType="single">
          <DatePickerInput id="dp" labelText="Date" placeholder="mm/dd/yyyy" />
        </DatePicker>
    props:
      - name: children
        type: expression
        label: Inputs
      - name: datePickerType
        type: string
        label: Type
        options:
          - { label: Simple, value: simple }
          - { label: Single, value: single }
          - { label: Range, value: range }
      - name: dateFormat
        type: string
        label: Date Format

  - label: TimePicker
    tagName: TimePicker
    category: Forms
    snippet: <TimePicker id="tp" labelText="Time" />
    props:
      - name: id
        type: string
        label: Id
      - name: labelText
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Search
    tagName: Search
    category: Forms
    snippet: <Search labelText="Search" placeholder="Search" />
    props:
      - name: labelText
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Containers ============================
  - label: Tile
    tagName: Tile
    category: Containers
    snippet: |
      <Tile>
          Tile content
        </Tile>
    props:
      - name: children
        type: expression
        label: Content

  - label: ClickableTile
    tagName: ClickableTile
    category: Containers
    snippet: <ClickableTile href="#">Clickable tile</ClickableTile>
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

  - label: ExpandableTile
    tagName: ExpandableTile
    category: Containers
    snippet: |
      <ExpandableTile>
          <div>Above the fold</div>
          <div>Below the fold</div>
        </ExpandableTile>
    props:
      - name: children
        type: expression
        label: Content
      - name: expanded
        type: boolean
        label: Expanded

  - label: SelectableTile
    tagName: SelectableTile
    category: Containers
    snippet: <SelectableTile id="st">Selectable tile</SelectableTile>
    props:
      - name: children
        type: expression
        label: Content
      - name: id
        type: string
        label: Id
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <Accordion>
          <AccordionItem title="Section 1">Panel one content</AccordionItem>
          <AccordionItem title="Section 2">Panel two content</AccordionItem>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: flush
        type: boolean
        label: Flush

  - label: AccordionItem
    tagName: AccordionItem
    category: Containers
    snippet: <AccordionItem title="Section">Panel content</AccordionItem>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: disabled
        type: boolean
        label: Disabled

  - label: ContainedList
    tagName: ContainedList
    category: Containers
    snippet: |
      <ContainedList label="List" kind="on-page">
          <ContainedListItem>Item one</ContainedListItem>
          <ContainedListItem>Item two</ContainedListItem>
        </ContainedList>
    props:
      - name: children
        type: expression
        label: Items
      - name: label
        type: string
        label: Label
      - name: kind
        type: string
        label: Kind
        options:
          - { label: On page, value: on-page }
          - { label: Disclosed, value: disclosed }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: ContainedListItem
    tagName: ContainedListItem
    category: Containers
    snippet: <ContainedListItem>List item</ContainedListItem>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Feedback ============================
  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag type="blue">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Red, value: red }
          - { label: Magenta, value: magenta }
          - { label: Purple, value: purple }
          - { label: Blue, value: blue }
          - { label: Cyan, value: cyan }
          - { label: Teal, value: teal }
          - { label: Green, value: green }
          - { label: Gray, value: gray }
          - { label: Cool gray, value: cool-gray }
          - { label: Warm gray, value: warm-gray }
          - { label: High contrast, value: high-contrast }
          - { label: Outline, value: outline }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: filter
        type: boolean
        label: Filter
      - name: disabled
        type: boolean
        label: Disabled

  - label: DismissibleTag
    tagName: DismissibleTag
    category: Feedback
    snippet: <DismissibleTag text="Tag" type="blue" />
    props:
      - name: text
        type: string
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Red, value: red }
          - { label: Blue, value: blue }
          - { label: Green, value: green }
          - { label: Gray, value: gray }
          - { label: Purple, value: purple }
          - { label: Teal, value: teal }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: InlineNotification
    tagName: InlineNotification
    category: Feedback
    snippet: <InlineNotification kind="info" title="Heads up" subtitle="Details go here." />
    props:
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Error, value: error }
          - { label: Info, value: info }
          - { label: Info square, value: info-square }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Warning alt, value: warning-alt }
      - name: lowContrast
        type: boolean
        label: Low Contrast
      - name: hideCloseButton
        type: boolean
        label: Hide Close Button

  - label: ToastNotification
    tagName: ToastNotification
    category: Feedback
    snippet: <ToastNotification kind="success" title="Saved" subtitle="Changes saved." caption="Just now" />
    props:
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: caption
        type: string
        label: Caption
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Error, value: error }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: lowContrast
        type: boolean
        label: Low Contrast

  - label: ActionableNotification
    tagName: ActionableNotification
    category: Feedback
    snippet: <ActionableNotification kind="error" title="Error" subtitle="Something went wrong." actionButtonLabel="Retry" inline />
    props:
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Error, value: error }
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: actionButtonLabel
        type: string
        label: Action Button Label
      - name: inline
        type: boolean
        label: Inline

  - label: Callout
    tagName: Callout
    category: Feedback
    snippet: <Callout kind="info" title="Note" subtitle="Useful background information." />
    props:
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Info, value: info }
          - { label: Warning, value: warning }

  - label: Loading
    tagName: Loading
    category: Feedback
    snippet: <Loading withOverlay={false} />
    props:
      - name: small
        type: boolean
        label: Small
      - name: withOverlay
        type: boolean
        label: With Overlay
      - name: active
        type: boolean
        label: Active

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar label="Progress" value={60} max={100} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Big, value: big }
      - name: status
        type: string
        label: Status
        options:
          - { label: Active, value: active }
          - { label: Finished, value: finished }
          - { label: Error, value: error }

  - label: InlineLoading
    tagName: InlineLoading
    category: Feedback
    snippet: <InlineLoading status="active" description="Loading..." />
    props:
      - name: status
        type: string
        label: Status
        options:
          - { label: Active, value: active }
          - { label: Finished, value: finished }
          - { label: Error, value: error }
          - { label: Inactive, value: inactive }
      - name: description
        type: string
        label: Description

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip label="Tooltip text" align="bottom">
          <button className="sb-tooltip-trigger" type="button">?</button>
        </Tooltip>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Trigger
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: DefinitionTooltip
    tagName: DefinitionTooltip
    category: Feedback
    snippet: |
      <DefinitionTooltip definition="A short definition." align="bottom">
          <span>defined term</span>
        </DefinitionTooltip>
    props:
      - name: definition
        type: string
        label: Definition
      - name: children
        type: expression
        label: Term
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Toggletip
    tagName: Toggletip
    category: Feedback
    snippet: |
      <Toggletip align="bottom">
          <ToggletipButton>Info</ToggletipButton>
          <ToggletipContent>Additional information goes here.</ToggletipContent>
        </Toggletip>
    props:
      - name: children
        type: expression
        label: Content
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: SkeletonText
    tagName: SkeletonText
    category: Feedback
    snippet: <SkeletonText paragraph lineCount={3} width="100%" />
    props:
      - name: heading
        type: boolean
        label: Heading
      - name: paragraph
        type: boolean
        label: Paragraph
      - name: lineCount
        type: number
        label: Line Count
      - name: width
        type: string
        label: Width

  - label: SkeletonPlaceholder
    tagName: SkeletonPlaceholder
    category: Feedback
    snippet: <SkeletonPlaceholder />
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Data ============================
  - label: DataTable
    tagName: DataTable
    category: Data
    description: Render-prop table — this snippet is a minimal static example.
    snippet: |
      <DataTable rows={[{ id: 'a', name: 'Load balancer', status: 'Active' }]} headers={[{ key: 'name', header: 'Name' }, { key: 'status', header: 'Status' }]}>
          {({ rows, headers, getHeaderProps, getTableProps }) => (
            <Table {...getTableProps()}>
              <TableHead>
                <TableRow>
                  {headers.map((header) => (
                    <TableHeader {...getHeaderProps({ header })} key={header.key}>{header.header}</TableHeader>
                  ))}
                </TableRow>
              </TableHead>
              <TableBody>
                {rows.map((row) => (
                  <TableRow key={row.id}>
                    {row.cells.map((cell) => (
                      <TableCell key={cell.id}>{cell.value}</TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </DataTable>
    props:
      - name: rows
        type: expression
        label: Rows
      - name: headers
        type: expression
        label: Headers
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }
      - name: useZebraStyles
        type: boolean
        label: Zebra Styles
      - name: isSortable
        type: boolean
        label: Sortable

  - label: StructuredList
    tagName: StructuredListWrapper
    category: Data
    snippet: |
      <StructuredListWrapper>
          <StructuredListHead>
            <StructuredListRow head>
              <StructuredListCell head>Column A</StructuredListCell>
              <StructuredListCell head>Column B</StructuredListCell>
            </StructuredListRow>
          </StructuredListHead>
          <StructuredListBody>
            <StructuredListRow>
              <StructuredListCell>Row 1A</StructuredListCell>
              <StructuredListCell>Row 1B</StructuredListCell>
            </StructuredListRow>
          </StructuredListBody>
        </StructuredListWrapper>
    props:
      - name: children
        type: expression
        label: Content
      - name: isCondensed
        type: boolean
        label: Condensed
      - name: isFlush
        type: boolean
        label: Flush

  - label: Pagination
    tagName: Pagination
    category: Data
    snippet: <Pagination totalItems={120} pageSize={10} pageSizes={[10, 20, 50]} page={1} />
    props:
      - name: totalItems
        type: number
        label: Total Items
      - name: pageSize
        type: number
        label: Page Size
      - name: pageSizes
        type: expression
        label: Page Sizes
      - name: page
        type: number
        label: Page

  - label: TreeView
    tagName: TreeView
    category: Data
    snippet: |
      <TreeView label="File system">
          <TreeNode label="Documents" value="docs" />
          <TreeNode label="Images" value="images" />
        </TreeView>
    props:
      - name: children
        type: expression
        label: Nodes
      - name: label
        type: string
        label: Label
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
      - name: hideLabel
        type: boolean
        label: Hide Label

  - label: TreeNode
    tagName: TreeNode
    category: Data
    snippet: <TreeNode label="Node" value="node" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: isExpanded
        type: boolean
        label: Expanded

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs>
          <TabList aria-label="List of tabs">
            <Tab>Tab 1</Tab>
            <Tab>Tab 2</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>Tab 1 content</TabPanel>
            <TabPanel>Tab 2 content</TabPanel>
          </TabPanels>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content

  - label: TabList
    tagName: TabList
    category: Navigation
    snippet: |
      <TabList aria-label="List of tabs">
          <Tab>Tab 1</Tab>
          <Tab>Tab 2</Tab>
        </TabList>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: contained
        type: boolean
        label: Contained
      - name: activation
        type: string
        label: Activation
        options:
          - { label: Automatic, value: automatic }
          - { label: Manual, value: manual }

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab>Tab</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: disabled
        type: boolean
        label: Disabled

  - label: TabPanels
    tagName: TabPanels
    category: Navigation
    snippet: |
      <TabPanels>
          <TabPanel>Panel content</TabPanel>
        </TabPanels>
    props:
      - name: children
        type: expression
        label: Panels

  - label: TabPanel
    tagName: TabPanel
    category: Navigation
    snippet: <TabPanel>Panel content</TabPanel>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <BreadcrumbItem href="#">One</BreadcrumbItem>
          <BreadcrumbItem href="#" isCurrentPage>Two</BreadcrumbItem>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Items
      - name: noTrailingSlash
        type: boolean
        label: No Trailing Slash

  - label: BreadcrumbItem
    tagName: BreadcrumbItem
    category: Navigation
    snippet: <BreadcrumbItem href="#">Page</BreadcrumbItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href
      - name: isCurrentPage
        type: boolean
        label: Current Page

  - label: Header
    tagName: Header
    category: Navigation
    snippet: |
      <Header aria-label="Platform name">
          <HeaderName href="#" prefix="IBM">Carbon</HeaderName>
          <HeaderNavigation aria-label="Main">
            <HeaderMenuItem href="#">Catalog</HeaderMenuItem>
            <HeaderMenuItem href="#">Docs</HeaderMenuItem>
          </HeaderNavigation>
        </Header>
    props:
      - name: children
        type: expression
        label: Content

  - label: HeaderName
    tagName: HeaderName
    category: Navigation
    snippet: <HeaderName href="#" prefix="IBM">Carbon</HeaderName>
    props:
      - name: children
        type: expression
        label: Name
      - name: prefix
        type: string
        label: Prefix
      - name: href
        type: string
        label: Href

  - label: HeaderNavigation
    tagName: HeaderNavigation
    category: Navigation
    snippet: |
      <HeaderNavigation aria-label="Main">
          <HeaderMenuItem href="#">Catalog</HeaderMenuItem>
        </HeaderNavigation>
    props:
      - name: children
        type: expression
        label: Items
      - name: aria-label
        type: string
        label: Aria Label

  - label: HeaderMenuItem
    tagName: HeaderMenuItem
    category: Navigation
    snippet: <HeaderMenuItem href="#">Menu item</HeaderMenuItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: Href

  - label: SideNav
    tagName: SideNav
    category: Navigation
    snippet: |
      <SideNav aria-label="Side navigation" expanded>
          <SideNavItems>
            <SideNavLink href="#">Dashboard</SideNavLink>
            <SideNavLink href="#">Reports</SideNavLink>
          </SideNavItems>
        </SideNav>
    props:
      - name: children
        type: expression
        label: Content
      - name: expanded
        type: boolean
        label: Expanded
      - name: isRail
        type: boolean
        label: Rail

  - label: SideNavItems
    tagName: SideNavItems
    category: Navigation
    snippet: |
      <SideNavItems>
          <SideNavLink href="#">Item</SideNavLink>
        </SideNavItems>
    props:
      - name: children
        type: expression
        label: Items

  - label: SideNavLink
    tagName: SideNavLink
    category: Navigation
    snippet: <SideNavLink href="#">Link</SideNavLink>
    props:
      - name: children
        type: expression
        label: Label
      - name: renderIcon
        type: icon
        iconSource: Icons
        iconNames: [Dashboard, Notification, Settings, Document]
        label: Icon
      - name: href
        type: string
        label: Href

  - label: OverflowMenu
    tagName: OverflowMenu
    category: Navigation
    snippet: |
      <OverflowMenu aria-label="Overflow menu">
          <OverflowMenuItem itemText="Edit" />
          <OverflowMenuItem itemText="Delete" isDelete />
        </OverflowMenu>
    props:
      - name: children
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: flipped
        type: boolean
        label: Flipped

  - label: OverflowMenuItem
    tagName: OverflowMenuItem
    category: Navigation
    snippet: <OverflowMenuItem itemText="Edit" />
    props:
      - name: itemText
        type: string
        label: Item Text
      - name: hasDivider
        type: boolean
        label: Has Divider
      - name: isDelete
        type: boolean
        label: Is Delete
      - name: disabled
        type: boolean
        label: Disabled

  - label: ContentSwitcher
    tagName: ContentSwitcher
    category: Navigation
    snippet: |
      <ContentSwitcher>
          <Switch name="one" text="First" />
          <Switch name="two" text="Second" />
        </ContentSwitcher>
    props:
      - name: children
        type: expression
        label: Switches
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: Switch
    tagName: Switch
    category: Navigation
    snippet: <Switch name="one" text="First" />
    props:
      - name: text
        type: string
        label: Text
      - name: name
        type: string
        label: Name

  # ============================ Overlays ============================
  - label: Modal
    tagName: Modal
    category: Overlays
    snippet: |
      <Modal open modalHeading="Add a custom domain" primaryButtonText="Add" secondaryButtonText="Cancel">
          Modal content goes here.
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: modalHeading
        type: string
        label: Heading
      - name: open
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: danger
        type: boolean
        label: Danger
      - name: passiveModal
        type: boolean
        label: Passive

  - label: ComposedModal
    tagName: ComposedModal
    category: Overlays
    snippet: |
      <ComposedModal open>
          <ModalHeader title="Modal title" />
          <ModalBody>Modal content goes here.</ModalBody>
          <ModalFooter primaryButtonText="Save" secondaryButtonText="Cancel" />
        </ComposedModal>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: danger
        type: boolean
        label: Danger

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover open align="bottom">
          <button type="button">Trigger</button>
          <PopoverContent>Popover content goes here.</PopoverContent>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: align
        type: string
        label: Align
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: open
        type: boolean
        label: Open
      - name: caret
        type: boolean
        label: Caret
`;
