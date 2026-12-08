export const EVERGREEN_YAML = `name: Evergreen
# Evergreen by Segment. Uses ui-box for styling — no external CSS file needed.
# ThemeProvider isn't required; default styles apply globally.
source:
  npm: "evergreen-ui"
  version: "7.1.9"

scope:
  - Button
  - IconButton
  - TextDropdownButton
  - Group
  - Text
  - Heading
  - Paragraph
  - Link
  - Small
  - Strong
  - Label
  - Code
  - Pre
  - ListItem
  - UnorderedList
  - OrderedList
  - TextInput
  - Textarea
  - Select
  - SearchInput
  - Checkbox
  - Switch
  - Radio
  - RadioGroup
  - Combobox
  - FilePicker
  - SegmentedControl
  - FormField
  - TagInput
  - TextInputField
  - TextareaField
  - SelectField
  - Pane
  - Card
  - Badge
  - Pill
  - Avatar
  - Table
  - StatusIndicator
  - Icon
  - Image
  - Alert
  - InlineAlert
  - Spinner
  - Tab
  - Tablist
  - SidebarTab
  - Menu
  - Dialog
  - SideSheet
  - Popover
  - Tooltip

scopeNamespace: Evergreen

tokens:
  colors:
    blue: "#3366ff"
    green: "#429777"
    red: "#d14343"
    orange: "#996a13"
    neutral: "#8f95b2"

components:
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button appearance="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Minimal, value: minimal }
          - { label: Destructive, value: destructive }
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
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
      - name: disabled
        type: boolean
        label: Disabled
      - name: isLoading
        type: boolean
        label: Loading
      - name: iconBefore
        type: string
        label: Icon Before
      - name: iconAfter
        type: string
        label: Icon After

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton icon="EditIcon" />
    props:
      - name: icon
        type: string
        label: Icon
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Minimal, value: minimal }
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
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

  - label: TextDropdownButton
    tagName: TextDropdownButton
    category: Buttons
    snippet: <TextDropdownButton>Options</TextDropdownButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: string
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Group
    tagName: Group
    category: Buttons
    snippet: |
      <Group>
          <Button>One</Button>
          <Button>Two</Button>
          <Button>Three</Button>
        </Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Heading
    tagName: Heading
    category: Typography
    snippet: <Heading size="600">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "100", value: "100" }
          - { label: "200", value: "200" }
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }
          - { label: "600", value: "600" }
          - { label: "700", value: "700" }
          - { label: "800", value: "800" }
          - { label: "900", value: "900" }
      - name: color
        type: string
        label: Color
      - name: marginTop
        type: number
        label: Margin Top

  - label: Text
    tagName: Text
    category: Typography
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }
          - { label: "600", value: "600" }
      - name: color
        type: string
        label: Color
        options:
          - { label: Muted, value: muted }
          - { label: Default, value: default }
          - { label: Dark, value: dark }
      - name: fontFamily
        type: string
        label: Font Family
        options:
          - { label: UI, value: ui }
          - { label: Display, value: display }
          - { label: Mono, value: mono }

  - label: Paragraph
    tagName: Paragraph
    category: Typography
    snippet: <Paragraph>A paragraph of body text.</Paragraph>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }
      - name: color
        type: string
        label: Color
        options:
          - { label: Muted, value: muted }
          - { label: Default, value: default }
      - name: marginTop
        type: number
        label: Margin Top

  - label: Link
    tagName: Link
    category: Typography
    snippet: <Link href="#">Learn more</Link>
    props:
      - name: children
        type: expression
        label: Text
      - name: href
        type: string
        label: Href
      - name: color
        type: string
        label: Color
        options:
          - { label: Blue, value: blue }
          - { label: Neutral, value: neutral }
          - { label: Green, value: green }
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }

  - label: Small
    tagName: Small
    category: Typography
    snippet: <Small>Small text</Small>
    props:
      - name: children
        type: expression
        label: Text

  - label: Strong
    tagName: Strong
    category: Typography
    snippet: <Strong>Bold text</Strong>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }
      - name: color
        type: string
        label: Color

  - label: Label
    tagName: Label
    category: Typography
    snippet: <Label htmlFor="input">Label</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }
      - name: htmlFor
        type: string
        label: For

  - label: Code
    tagName: Code
    category: Typography
    snippet: <Code>const x = 1</Code>
    props:
      - name: children
        type: expression
        label: Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Minimal, value: minimal }
      - name: size
        type: number
        label: Size

  - label: Pre
    tagName: Pre
    category: Typography
    snippet: <Pre>Preformatted text</Pre>
    props:
      - name: children
        type: expression
        label: Content

  - label: ListItem
    tagName: ListItem
    category: Typography
    snippet: <ListItem>List item</ListItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: icon
        type: string
        label: Icon
      - name: iconColor
        type: string
        label: Icon Color

  - label: UnorderedList
    tagName: UnorderedList
    category: Typography
    snippet: |
      <UnorderedList>
          <ListItem>Item one</ListItem>
          <ListItem>Item two</ListItem>
        </UnorderedList>
    props:
      - name: children
        type: expression
        label: Items
      - name: icon
        type: string
        label: Icon
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }

  - label: OrderedList
    tagName: OrderedList
    category: Typography
    snippet: |
      <OrderedList>
          <ListItem>Item one</ListItem>
          <ListItem>Item two</ListItem>
        </OrderedList>
    props:
      - name: children
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: "300", value: "300" }
          - { label: "400", value: "400" }
          - { label: "500", value: "500" }

  - label: TextInput
    tagName: TextInput
    category: Inputs
    snippet: <TextInput placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled
      - name: isInvalid
        type: boolean
        label: Invalid
      - name: required
        type: boolean
        label: Required

  - label: Textarea
    tagName: Textarea
    category: Inputs
    snippet: <Textarea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: isInvalid
        type: boolean
        label: Invalid
      - name: required
        type: boolean
        label: Required

  - label: Select
    tagName: Select
    category: Inputs
    snippet: |
      <Select>
          <option value="a">Option A</option>
          <option value="b">Option B</option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Inputs
    snippet: <Checkbox label="Accept terms" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: indeterminate
        type: boolean
        label: Indeterminate

  - label: Switch
    tagName: Switch
    category: Inputs
    snippet: <Switch />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: height
        type: number
        label: Height
      - name: hasCheckIcon
        type: boolean
        label: Has Check Icon

  - label: SearchInput
    tagName: SearchInput
    category: Inputs
    snippet: <SearchInput placeholder="Search..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled

  - label: TextInputField
    tagName: TextInputField
    category: Inputs
    snippet: <TextInputField label="Full name" placeholder="Jane Smith" />
    props:
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: placeholder
        type: string
        label: Placeholder
      - name: required
        type: boolean
        label: Required
      - name: isInvalid
        type: boolean
        label: Invalid
      - name: validationMessage
        type: string
        label: Validation Message

  - label: TextareaField
    tagName: TextareaField
    category: Inputs
    snippet: <TextareaField label="Description" placeholder="Enter description..." />
    props:
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: placeholder
        type: string
        label: Placeholder
      - name: required
        type: boolean
        label: Required

  - label: SelectField
    tagName: SelectField
    category: Inputs
    snippet: |
      <SelectField label="Country">
          <option value="us">United States</option>
          <option value="uk">United Kingdom</option>
        </SelectField>
    props:
      - name: children
        type: expression
        label: Options
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: required
        type: boolean
        label: Required

  - label: Radio
    tagName: Radio
    category: Inputs
    snippet: <Radio label="Option A" name="group" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name
      - name: size
        type: string
        label: Size
        options:
          - { label: "12", value: "12" }
          - { label: "16", value: "16" }

  - label: RadioGroup
    tagName: RadioGroup
    category: Inputs
    snippet: <RadioGroup label="Choices" value="a" />
    props:
      - name: value
        type: string
        label: Value
      - name: label
        type: string
        label: Label
      - name: size
        type: string
        label: Size
        options:
          - { label: "12", value: "12" }
          - { label: "16", value: "16" }

  - label: Combobox
    tagName: Combobox
    category: Inputs
    snippet: <Combobox placeholder="Select item..." />
    props:
      - name: width
        type: number
        label: Width
      - name: placeholder
        type: string
        label: Placeholder
      - name: openOnFocus
        type: boolean
        label: Open On Focus
      - name: disabled
        type: boolean
        label: Disabled

  - label: FilePicker
    tagName: FilePicker
    category: Inputs
    snippet: <FilePicker />
    props:
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled
      - name: multiple
        type: boolean
        label: Multiple

  - label: SegmentedControl
    tagName: SegmentedControl
    category: Inputs
    snippet: <SegmentedControl value="a" />
    props:
      - name: value
        type: string
        label: Value
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled

  - label: FormField
    tagName: FormField
    category: Inputs
    snippet: |
      <FormField label="Field label">
          <TextInput placeholder="Value" />
        </FormField>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: description
        type: string
        label: Description
      - name: isRequired
        type: boolean
        label: Required
      - name: validationMessage
        type: string
        label: Validation Message

  - label: TagInput
    tagName: TagInput
    category: Inputs
    snippet: <TagInput values={[]} />
    props:
      - name: values
        type: expression
        label: Values
      - name: width
        type: number
        label: Width
      - name: disabled
        type: boolean
        label: Disabled

  - label: Pane
    tagName: Pane
    category: Layout
    description: Evergreen's styled Box primitive — full ui-box prop API.
    snippet: |
      <Pane padding={16} background="tint1">
          <Text>Content</Text>
        </Pane>
    props:
      - name: children
        type: expression
        label: Content
      - name: background
        type: string
        label: Background
        options:
          - { label: Tint 1, value: tint1 }
          - { label: Tint 2, value: tint2 }
          - { label: Overlay, value: overlay }
      - name: padding
        type: number
        label: Padding
      - name: elevation
        type: string
        label: Elevation
        options:
          - { label: "0", value: "0" }
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: display
        type: string
        label: Display
        options:
          - { label: Flex, value: flex }
          - { label: Block, value: block }
      - name: border
        type: boolean
        label: Border

  - label: Card
    tagName: Card
    category: Layout
    snippet: |
      <Card background="tint2" padding={16} elevation={1}>
          <Text>Card content</Text>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: background
        type: string
        label: Background
        options:
          - { label: Tint 1, value: tint1 }
          - { label: Tint 2, value: tint2 }
      - name: elevation
        type: string
        label: Elevation
        options:
          - { label: "0", value: "0" }
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
      - name: padding
        type: number
        label: Padding
      - name: border
        type: boolean
        label: Border
      - name: hoverElevation
        type: number
        label: Hover Elevation

  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert intent="success" title="Success">Operation completed.</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: title
        type: string
        label: Title
      - name: hasIcon
        type: boolean
        label: Has Icon
      - name: hasTrim
        type: boolean
        label: Has Trim

  - label: InlineAlert
    tagName: InlineAlert
    category: Feedback
    snippet: <InlineAlert intent="warning">Please review your input.</InlineAlert>
    props:
      - name: children
        type: expression
        label: Content
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: hasIcon
        type: boolean
        label: Has Icon

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: size
        type: number
        label: Size
      - name: delay
        type: number
        label: Delay

  - label: Badge
    tagName: Badge
    category: Data display
    snippet: <Badge color="green">New</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Green, value: green }
          - { label: Blue, value: blue }
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Purple, value: purple }
          - { label: Yellow, value: yellow }
          - { label: Teal, value: teal }
      - name: isSolid
        type: boolean
        label: Solid

  - label: Pill
    tagName: Pill
    category: Data display
    snippet: <Pill color="blue">5</Pill>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Green, value: green }
          - { label: Blue, value: blue }
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Purple, value: purple }
      - name: isSolid
        type: boolean
        label: Solid

  - label: Avatar
    tagName: Avatar
    category: Data display
    snippet: <Avatar name="Jane Smith" size={40} />
    props:
      - name: name
        type: string
        label: Name
      - name: src
        type: string
        label: Image URL
      - name: size
        type: number
        label: Size
      - name: color
        type: string
        label: Color
        options:
          - { label: Automatic, value: automatic }
          - { label: Blue, value: blue }
          - { label: Green, value: green }
          - { label: Red, value: red }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Round, value: round }
          - { label: Square, value: square }

  - label: Table
    tagName: Table
    category: Data display
    snippet: |
      <Table>
          <Table.Head>
            <Table.TextHeaderCell>Name</Table.TextHeaderCell>
            <Table.TextHeaderCell>Role</Table.TextHeaderCell>
          </Table.Head>
          <Table.Body>
            <Table.Row>
              <Table.TextCell>Alice</Table.TextCell>
              <Table.TextCell>Admin</Table.TextCell>
            </Table.Row>
          </Table.Body>
        </Table>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table.Head
    tagName: Table.Head
    category: Data display
    snippet: |
      <Table.Head>
          <Table.TextHeaderCell>Column</Table.TextHeaderCell>
        </Table.Head>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table.Body
    tagName: Table.Body
    category: Data display
    snippet: |
      <Table.Body>
          <Table.Row>
            <Table.TextCell>Cell</Table.TextCell>
          </Table.Row>
        </Table.Body>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table.Row
    tagName: Table.Row
    category: Data display
    snippet: |
      <Table.Row>
          <Table.TextCell>Cell</Table.TextCell>
        </Table.Row>
    props:
      - name: children
        type: expression
        label: Content
      - name: isSelectable
        type: boolean
        label: Selectable
      - name: height
        type: number
        label: Height

  - label: Table.TextCell
    tagName: Table.TextCell
    category: Data display
    snippet: <Table.TextCell>Cell content</Table.TextCell>
    props:
      - name: children
        type: expression
        label: Content

  - label: Table.TextHeaderCell
    tagName: Table.TextHeaderCell
    category: Data display
    snippet: <Table.TextHeaderCell>Header</Table.TextHeaderCell>
    props:
      - name: children
        type: expression
        label: Content

  - label: StatusIndicator
    tagName: StatusIndicator
    category: Data display
    snippet: <StatusIndicator color="success">Active</StatusIndicator>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
          - { label: Info, value: info }

  - label: Icon
    tagName: Icon
    category: Data display
    snippet: <Icon icon="PlusIcon" size={16} />
    props:
      - name: icon
        type: string
        label: Icon
      - name: size
        type: number
        label: Size
      - name: color
        type: string
        label: Color

  - label: Image
    tagName: Image
    category: Data display
    snippet: <Image src="https://via.placeholder.com/80" width={80} height={80} alt="Image" />
    props:
      - name: src
        type: string
        label: Src
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: alt
        type: string
        label: Alt

  - label: Tablist
    tagName: Tablist
    category: Navigation
    snippet: |
      <Tablist>
          <Tab isSelected>One</Tab>
          <Tab>Two</Tab>
          <Tab>Three</Tab>
        </Tablist>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: marginBottom
        type: number
        label: Margin Bottom

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab isSelected>Tab</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: isSelected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled
      - name: id
        type: string
        label: ID

  - label: SidebarTab
    tagName: SidebarTab
    category: Navigation
    snippet: <SidebarTab isSelected>Dashboard</SidebarTab>
    props:
      - name: children
        type: expression
        label: Label
      - name: isSelected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled

  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Pane border>
          <Menu>
            <Menu.Group>
              <Menu.Item icon="EditIcon">Edit</Menu.Item>
              <Menu.Item icon="TrashIcon" intent="danger">Delete</Menu.Item>
            </Menu.Group>
          </Menu>
        </Pane>
    props:
      - name: children
        type: expression
        label: Content

  - label: Menu.Item
    tagName: Menu.Item
    category: Navigation
    snippet: <Menu.Item icon="EditIcon">Edit</Menu.Item>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: string
        label: Icon
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Danger, value: danger }
      - name: secondaryText
        type: string
        label: Secondary Text

  - label: Menu.Group
    tagName: Menu.Group
    category: Navigation
    snippet: |
      <Menu.Group title="Actions">
          <Menu.Item>Option</Menu.Item>
        </Menu.Group>
    props:
      - name: children
        type: expression
        label: Items
      - name: title
        type: string
        label: Title

  - label: Menu.Divider
    tagName: Menu.Divider
    category: Navigation
    snippet: <Menu.Divider />
    props: []

  - label: Dialog
    tagName: Dialog
    category: Overlays
    snippet: <Dialog isShown title="Confirm" intent="none" confirmLabel="Confirm">Are you sure?</Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: isShown
        type: boolean
        label: Shown
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Danger, value: danger }
      - name: width
        type: number
        label: Width
      - name: confirmLabel
        type: string
        label: Confirm Label

  - label: SideSheet
    tagName: SideSheet
    category: Overlays
    snippet: <SideSheet isShown><Pane padding={16}><Text>Side sheet content</Text></Pane></SideSheet>
    props:
      - name: children
        type: expression
        label: Content
      - name: isShown
        type: boolean
        label: Shown
      - name: width
        type: number
        label: Width
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover position="bottom">
          <Button>Open Popover</Button>
        </Popover>
    props:
      - name: children
        type: expression
        label: Trigger
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    snippet: |
      <Tooltip content="Helpful hint">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Trigger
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
`;
