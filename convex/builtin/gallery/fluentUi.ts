export const FLUENT_UI_YAML = `name: Fluent UI v9
# Microsoft Fluent UI v9 (@fluentui/react-components) — uses Griffel as its
# CSS-in-JS runtime. Griffel injects styles into \`document.head\` at runtime,
# which would leak into the host app in an iframe preview — so we declare
# \`styleCache: griffel\` and the resolver wraps the preview in RendererProvider
# with targetDocument pointed at the iframe's Document.
#
# Roster verified against the package's actual exports at v9.58.0 (the pinned
# version). Note: \`ColorPicker\` is NOT a stable v9 export — the stable colour
# component is \`SwatchPicker\` — so the roster uses that instead.
source:
  npm: "@fluentui/react-components"
  version: "9.58.0"

scope:
  # Provider + theme refs
  - FluentProvider
  - webLightTheme
  - webDarkTheme
  # Buttons
  - Button
  - CompoundButton
  - ToggleButton
  - MenuButton
  - SplitButton
  # Text
  - Display
  - LargeTitle
  - Title1
  - Title2
  - Title3
  - Subtitle1
  - Subtitle2
  - Body1
  - Body2
  - Caption1
  - Caption2
  - Text
  - Link
  # Forms
  - Input
  - Textarea
  - Checkbox
  - Switch
  - Slider
  - Dropdown
  - Option
  - OptionGroup
  - Combobox
  - SpinButton
  - RadioGroup
  - Radio
  - Field
  - Label
  - Rating
  - RatingDisplay
  - SearchBox
  - TagPicker
  - TagPickerControl
  - TagPickerInput
  - TagPickerList
  - TagPickerOption
  - SwatchPicker
  - ColorSwatch
  # Containers
  - Card
  - CardHeader
  - CardFooter
  - CardPreview
  - Divider
  - Accordion
  - AccordionItem
  - AccordionHeader
  - AccordionPanel
  # Data
  - Avatar
  - AvatarGroup
  - AvatarGroupItem
  - AvatarGroupPopover
  - Persona
  - Image
  - Tag
  - TagGroup
  - Table
  - TableHeader
  - TableHeaderCell
  - TableBody
  - TableRow
  - TableCell
  - TableCellLayout
  - DataGrid
  - DataGridHeader
  - DataGridHeaderCell
  - DataGridBody
  - DataGridRow
  - DataGridCell
  - Tree
  - TreeItem
  - TreeItemLayout
  # Feedback
  - Badge
  - CounterBadge
  - PresenceBadge
  - MessageBar
  - MessageBarBody
  - MessageBarTitle
  - MessageBarActions
  - Spinner
  - ProgressBar
  - Skeleton
  - SkeletonItem
  - Toast
  - ToastTitle
  - ToastBody
  - Tooltip
  # Navigation
  - TabList
  - Tab
  - Breadcrumb
  - BreadcrumbItem
  - BreadcrumbButton
  - BreadcrumbDivider
  - Menu
  - MenuTrigger
  - MenuPopover
  - MenuList
  - MenuItem
  - Toolbar
  - ToolbarButton
  - ToolbarDivider
  # Overlays
  - Dialog
  - DialogTrigger
  - DialogSurface
  - DialogTitle
  - DialogBody
  - DialogContent
  - DialogActions
  - Popover
  - PopoverTrigger
  - PopoverSurface
  - Drawer
  - OverlayDrawer
  - InlineDrawer
  - DrawerHeader
  - DrawerHeaderTitle
  - DrawerBody

scopeNamespace: Fluent

# Icons ship as a separate package. We load @fluentui/react-icons alongside and
# expose it under the \`Icons\` namespace so icon props can reference e.g.
# \`<Icons.AddRegular />\`. The picker grids are narrowed via \`iconNames\` on
# each icon prop to keep them manageable (the pack ships ~10k icons).
additionalModules:
  - npm: "@fluentui/react-icons"
    version: "2.0.328"
    scopeNamespace: Icons

styleCache:
  kind: griffel

themeModes:
  - light
  - dark

providers:
  - import: FluentProvider
    props:
      theme:
        $mode:
          light:
            $ref: webLightTheme
          dark:
            $ref: webDarkTheme

tokens:
  colors:
    Brand: "#0f6cbd"
    Neutral: "#242424"
    Success: "#107c10"
    Warning: "#f7630c"
    Danger: "#c50f1f"

components:
  # ============================ Buttons ============================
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
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rounded, value: rounded }
          - { label: Circular, value: circular }
          - { label: Square, value: square }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [AddRegular, EditRegular, DeleteRegular, SaveRegular, SearchRegular, SettingsRegular, ArrowRightRegular, CheckmarkRegular]
        label: Icon
      - name: iconPosition
        type: string
        label: Icon Position
        options:
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: disabled
        type: boolean
        label: Disabled

  - label: CompoundButton
    tagName: CompoundButton
    category: Buttons
    snippet: <CompoundButton secondaryContent="Secondary copy">Primary text</CompoundButton>
    props:
      - name: children
        type: expression
        label: Primary Text
      - name: secondaryContent
        type: string
        label: Secondary Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [PersonRegular, MailRegular, CalendarRegular, SettingsRegular]
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: ToggleButton
    tagName: ToggleButton
    category: Buttons
    snippet: <ToggleButton>Toggle</ToggleButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
      - name: defaultChecked
        type: boolean
        label: Checked
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [StarRegular, HeartRegular, BookmarkRegular]
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: MenuButton
    tagName: MenuButton
    category: Buttons
    snippet: <MenuButton>Open menu</MenuButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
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

  - label: SplitButton
    tagName: SplitButton
    category: Buttons
    snippet: |
      <SplitButton menuButton={{}}>Split</SplitButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
          - { label: Transparent, value: transparent }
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

  # ============================ Text ============================
  - label: Display
    tagName: Display
    category: Text
    snippet: <Display>Display</Display>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: LargeTitle
    tagName: LargeTitle
    category: Text
    snippet: <LargeTitle>Large title</LargeTitle>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Title1
    tagName: Title1
    category: Text
    snippet: <Title1>Title 1</Title1>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Title2
    tagName: Title2
    category: Text
    snippet: <Title2>Title 2</Title2>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Title3
    tagName: Title3
    category: Text
    snippet: <Title3>Title 3</Title3>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Subtitle1
    tagName: Subtitle1
    category: Text
    snippet: <Subtitle1>Subtitle 1</Subtitle1>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Subtitle2
    tagName: Subtitle2
    category: Text
    snippet: <Subtitle2>Subtitle 2</Subtitle2>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: Element

  - label: Body1
    tagName: Body1
    category: Text
    snippet: <Body1>Body text</Body1>
    props:
      - name: children
        type: expression
        label: Text

  - label: Body2
    tagName: Body2
    category: Text
    snippet: <Body2>Body text</Body2>
    props:
      - name: children
        type: expression
        label: Text

  - label: Caption1
    tagName: Caption1
    category: Text
    snippet: <Caption1>Caption</Caption1>
    props:
      - name: children
        type: expression
        label: Text

  - label: Caption2
    tagName: Caption2
    category: Text
    snippet: <Caption2>Caption</Caption2>
    props:
      - name: children
        type: expression
        label: Text

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: number
        label: Size
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Regular, value: regular }
          - { label: Medium, value: medium }
          - { label: Semibold, value: semibold }
          - { label: Bold, value: bold }
      - name: italic
        type: boolean
        label: Italic
      - name: underline
        type: boolean
        label: Underline
      - name: strikethrough
        type: boolean
        label: Strikethrough
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Justify, value: justify }

  - label: Link
    tagName: Link
    category: Text
    snippet: <Link href="#">Link</Link>
    props:
      - name: children
        type: expression
        label: Text
      - name: href
        type: string
        label: Href
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
      - name: inline
        type: boolean
        label: Inline
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Forms ============================
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter text" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Underline, value: underline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Email, value: email }
          - { label: Number, value: number }
          - { label: Tel, value: tel }
          - { label: URL, value: url }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Enter long text" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: resize
        type: string
        label: Resize
        options:
          - { label: None, value: none }
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
          - { label: Both, value: both }
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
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

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox label="Check me" />
    props:
      - name: label
        type: expression
        label: Label
      - name: defaultChecked
        type: boolean
        label: Checked
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Square, value: square }
          - { label: Circular, value: circular }
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: labelPosition
        type: string
        label: Label Position
        options:
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch label="Enable" />
    props:
      - name: label
        type: expression
        label: Label
      - name: defaultChecked
        type: boolean
        label: Checked
      - name: labelPosition
        type: string
        label: Label Position
        options:
          - { label: Above, value: above }
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={50} />
    props:
      - name: defaultValue
        type: number
        label: Default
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
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: vertical
        type: boolean
        label: Vertical
      - name: disabled
        type: boolean
        label: Disabled

  - label: Dropdown
    tagName: Dropdown
    category: Forms
    snippet: |
      <Dropdown placeholder="Select an option">
          <Option>Option 1</Option>
          <Option>Option 2</Option>
        </Dropdown>
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: children
        type: expression
        label: Options
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Underline, value: underline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: multiselect
        type: boolean
        label: Multiselect
      - name: disabled
        type: boolean
        label: Disabled

  - label: Combobox
    tagName: Combobox
    category: Forms
    snippet: |
      <Combobox placeholder="Select an option">
          <Option>Option 1</Option>
          <Option>Option 2</Option>
        </Combobox>
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: children
        type: expression
        label: Options
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Underline, value: underline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: freeform
        type: boolean
        label: Freeform
      - name: disabled
        type: boolean
        label: Disabled

  - label: SpinButton
    tagName: SpinButton
    category: Forms
    snippet: <SpinButton defaultValue={10} min={0} max={100} />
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
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Underline, value: underline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup>
          <Radio value="1" label="Option 1" />
          <Radio value="2" label="Option 2" />
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Radios
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
          - { label: Horizontal stacked, value: horizontal-stacked }
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="1" label="Option" />
    props:
      - name: label
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: labelPosition
        type: string
        label: Label Position
        options:
          - { label: After, value: after }
          - { label: Below, value: below }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Field
    tagName: Field
    category: Forms
    snippet: |
      <Field label="Name">
          <Input />
        </Field>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Control
      - name: hint
        type: string
        label: Hint
      - name: validationMessage
        type: string
        label: Validation Message
      - name: validationState
        type: string
        label: Validation State
        options:
          - { label: None, value: none }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
      - name: required
        type: boolean
        label: Required
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }

  - label: Label
    tagName: Label
    category: Forms
    snippet: <Label>Label</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Regular, value: regular }
          - { label: Semibold, value: semibold }
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled

  - label: Rating
    tagName: Rating
    category: Forms
    snippet: <Rating defaultValue={3} />
    props:
      - name: defaultValue
        type: number
        label: Default Value
      - name: max
        type: number
        label: Max
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
      - name: step
        type: number
        label: Step
        options:
          - { label: Half, value: 0.5 }
          - { label: Whole, value: 1 }

  - label: SearchBox
    tagName: SearchBox
    category: Forms
    snippet: <SearchBox placeholder="Search" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Outline, value: outline }
          - { label: Underline, value: underline }
          - { label: Filled darker, value: filled-darker }
          - { label: Filled lighter, value: filled-lighter }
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

  - label: TagPicker
    tagName: TagPicker
    category: Forms
    snippet: |
      <TagPicker>
          <TagPickerControl>
            <TagPickerInput aria-label="Select tags" />
          </TagPickerControl>
          <TagPickerList>
            <TagPickerOption value="1">Option 1</TagPickerOption>
          </TagPickerList>
        </TagPicker>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: disabled
        type: boolean
        label: Disabled

  - label: SwatchPicker
    tagName: SwatchPicker
    category: Forms
    snippet: |
      <SwatchPicker>
          <ColorSwatch color="#0f6cbd" value="brand" aria-label="Brand" />
          <ColorSwatch color="#107c10" value="success" aria-label="Success" />
        </SwatchPicker>
    props:
      - name: children
        type: expression
        label: Swatches
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rounded, value: rounded }
          - { label: Square, value: square }
          - { label: Circular, value: circular }
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Grid, value: grid }
          - { label: Row, value: row }

  # ============================ Containers ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card>
          <CardHeader header={<Body1><b>Title</b></Body1>} />
          Content goes here.
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Filled, value: filled }
          - { label: Filled alternative, value: filled-alternative }
          - { label: Outline, value: outline }
          - { label: Subtle, value: subtle }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: focusMode
        type: string
        label: Focus Mode
        options:
          - { label: Off, value: off }
          - { label: No tab, value: no-tab }
          - { label: Tab exit, value: tab-exit }
          - { label: Tab only, value: tab-only }

  - label: CardHeader
    tagName: CardHeader
    category: Containers
    snippet: <CardHeader header={<Body1><b>Title</b></Body1>} description={<Caption1>Description</Caption1>} />
    props:
      - name: header
        type: expression
        label: Header
      - name: description
        type: expression
        label: Description
      - name: image
        type: expression
        label: Image
      - name: action
        type: expression
        label: Action

  - label: CardFooter
    tagName: CardFooter
    category: Containers
    snippet: |
      <CardFooter>
          <Button>Action</Button>
        </CardFooter>
    props:
      - name: children
        type: expression
        label: Content
      - name: action
        type: expression
        label: Action

  - label: CardPreview
    tagName: CardPreview
    category: Containers
    snippet: |
      <CardPreview>
          <img src="https://picsum.photos/300/120" alt="" />
        </CardPreview>
    props:
      - name: children
        type: expression
        label: Content
      - name: logo
        type: expression
        label: Logo

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: children
        type: expression
        label: Label
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Brand, value: brand }
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
          - { label: Strong, value: strong }
      - name: alignContent
        type: string
        label: Align Content
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
      - name: vertical
        type: boolean
        label: Vertical
      - name: inset
        type: boolean
        label: Inset

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <Accordion collapsible>
          <AccordionItem value="1">
            <AccordionHeader>Section one</AccordionHeader>
            <AccordionPanel>Panel one content.</AccordionPanel>
          </AccordionItem>
          <AccordionItem value="2">
            <AccordionHeader>Section two</AccordionHeader>
            <AccordionPanel>Panel two content.</AccordionPanel>
          </AccordionItem>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Items
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: multiple
        type: boolean
        label: Multiple

  - label: AccordionItem
    tagName: AccordionItem
    category: Containers
    snippet: |
      <AccordionItem value="1">
          <AccordionHeader>Section</AccordionHeader>
          <AccordionPanel>Panel content.</AccordionPanel>
        </AccordionItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value

  - label: AccordionHeader
    tagName: AccordionHeader
    category: Containers
    snippet: <AccordionHeader>Section</AccordionHeader>
    props:
      - name: children
        type: expression
        label: Text
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [FolderRegular, DocumentRegular, SettingsRegular]
        label: Icon
      - name: expandIconPosition
        type: string
        label: Expand Icon Position
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }

  - label: AccordionPanel
    tagName: AccordionPanel
    category: Containers
    snippet: <AccordionPanel>Panel content.</AccordionPanel>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Data ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="Dom White" />
    props:
      - name: name
        type: string
        label: Name
      - name: image
        type: expression
        label: Image
      - name: size
        type: number
        label: Size
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Circular, value: circular }
          - { label: Square, value: square }
      - name: color
        type: string
        label: Color
        options:
          - { label: Neutral, value: neutral }
          - { label: Brand, value: brand }
          - { label: Colorful, value: colorful }
      - name: badge
        type: expression
        label: Badge
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [PersonRegular, PersonCircleRegular]
        label: Icon

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup>
          <AvatarGroupItem name="Dom White" />
          <AvatarGroupItem name="Ada Lovelace" />
          <AvatarGroupItem name="Alan Turing" />
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Avatars
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Spread, value: spread }
          - { label: Stack, value: stack }
          - { label: Pie, value: pie }
      - name: size
        type: number
        label: Size

  - label: Persona
    tagName: Persona
    category: Data
    snippet: |
      <Persona name="Dom White" secondaryText="Designer" presence={{ status: "available" }} />
    props:
      - name: name
        type: string
        label: Name
      - name: secondaryText
        type: string
        label: Secondary Text
      - name: tertiaryText
        type: string
        label: Tertiary Text
      - name: presence
        type: expression
        label: Presence
      - name: avatar
        type: expression
        label: Avatar
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
          - { label: Huge, value: huge }
      - name: textAlignment
        type: string
        label: Text Alignment
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://picsum.photos/240/120" alt="" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt Text
      - name: fit
        type: string
        label: Fit
        options:
          - { label: None, value: none }
          - { label: Center, value: center }
          - { label: Contain, value: contain }
          - { label: Cover, value: cover }
          - { label: Default, value: default }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Square, value: square }
          - { label: Circular, value: circular }
          - { label: Rounded, value: rounded }
      - name: bordered
        type: boolean
        label: Bordered
      - name: shadow
        type: boolean
        label: Shadow

  - label: Tag
    tagName: Tag
    category: Data
    snippet: <Tag>Tag</Tag>
    props:
      - name: children
        type: expression
        label: Text
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Filled, value: filled }
          - { label: Outline, value: outline }
          - { label: Brand, value: brand }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rounded, value: rounded }
          - { label: Circular, value: circular }
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: dismissible
        type: boolean
        label: Dismissible
      - name: disabled
        type: boolean
        label: Disabled

  - label: TagGroup
    tagName: TagGroup
    category: Data
    snippet: |
      <TagGroup>
          <Tag>One</Tag>
          <Tag>Two</Tag>
        </TagGroup>
    props:
      - name: children
        type: expression
        label: Tags
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Table
    tagName: Table
    category: Data
    snippet: |
      <Table>
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Name</TableHeaderCell>
              <TableHeaderCell>Role</TableHeaderCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>Dom White</TableCell>
              <TableCell>Designer</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: noNativeElements
        type: boolean
        label: No Native Elements

  - label: DataGrid
    tagName: DataGrid
    category: Data
    description: Data-heavy grid — this snippet is a minimal static example; pass items/columns in real usage.
    snippet: |
      <DataGrid items={[]} columns={[]}>
          <DataGridHeader>
            <DataGridRow>
              <DataGridHeaderCell>Name</DataGridHeaderCell>
            </DataGridRow>
          </DataGridHeader>
          <DataGridBody>
            <DataGridRow>
              <DataGridCell>Dom White</DataGridCell>
            </DataGridRow>
          </DataGridBody>
        </DataGrid>
    props:
      - name: columns
        type: expression
        label: Columns
      - name: items
        type: expression
        label: Items
      - name: sortable
        type: boolean
        label: Sortable
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiselect, value: multiselect }
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Tree
    tagName: Tree
    category: Data
    snippet: |
      <Tree aria-label="Tree">
          <TreeItem itemType="branch">
            <TreeItemLayout>Parent</TreeItemLayout>
            <Tree>
              <TreeItem itemType="leaf">
                <TreeItemLayout>Child</TreeItemLayout>
              </TreeItem>
            </Tree>
          </TreeItem>
        </Tree>
    props:
      - name: children
        type: expression
        label: Items
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Subtle, value: subtle }
          - { label: Subtle alpha, value: subtle-alpha }
          - { label: Transparent, value: transparent }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: TreeItem
    tagName: TreeItem
    category: Data
    snippet: |
      <TreeItem itemType="leaf">
          <TreeItemLayout>Item</TreeItemLayout>
        </TreeItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: itemType
        type: string
        label: Item Type
        options:
          - { label: Branch, value: branch }
          - { label: Leaf, value: leaf }
      - name: value
        type: string
        label: Value

  # ============================ Feedback ============================
  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge>Badge</Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Filled, value: filled }
          - { label: Ghost, value: ghost }
          - { label: Outline, value: outline }
          - { label: Tint, value: tint }
      - name: color
        type: string
        label: Color
        options:
          - { label: Brand, value: brand }
          - { label: Danger, value: danger }
          - { label: Important, value: important }
          - { label: Informative, value: informative }
          - { label: Severe, value: severe }
          - { label: Subtle, value: subtle }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Circular, value: circular }
          - { label: Rounded, value: rounded }
          - { label: Square, value: square }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [CheckmarkRegular, InfoRegular, WarningRegular, DismissRegular]
        label: Icon

  - label: CounterBadge
    tagName: CounterBadge
    category: Feedback
    snippet: <CounterBadge count={5} />
    props:
      - name: count
        type: number
        label: Count
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Filled, value: filled }
          - { label: Ghost, value: ghost }
      - name: color
        type: string
        label: Color
        options:
          - { label: Brand, value: brand }
          - { label: Danger, value: danger }
          - { label: Important, value: important }
          - { label: Informative, value: informative }
          - { label: Severe, value: severe }
          - { label: Subtle, value: subtle }
          - { label: Success, value: success }
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
      - name: showZero
        type: boolean
        label: Show Zero
      - name: dot
        type: boolean
        label: Dot

  - label: PresenceBadge
    tagName: PresenceBadge
    category: Feedback
    snippet: <PresenceBadge status="available" />
    props:
      - name: status
        type: string
        label: Status
        options:
          - { label: Available, value: available }
          - { label: Away, value: away }
          - { label: Busy, value: busy }
          - { label: Do not disturb, value: do-not-disturb }
          - { label: Offline, value: offline }
          - { label: Out of office, value: out-of-office }
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
      - name: outOfOffice
        type: boolean
        label: Out Of Office

  - label: MessageBar
    tagName: MessageBar
    category: Feedback
    snippet: |
      <MessageBar>
          <MessageBarBody>
            <MessageBarTitle>Title</MessageBarTitle>
            Descriptive message goes here.
          </MessageBarBody>
        </MessageBar>
    props:
      - name: children
        type: expression
        label: Content
      - name: intent
        type: string
        label: Intent
        options:
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
          - { label: Success, value: success }
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Singleline, value: singleline }
          - { label: Multiline, value: multiline }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rounded, value: rounded }
          - { label: Square, value: square }
      - name: politeness
        type: string
        label: Politeness
        options:
          - { label: Assertive, value: assertive }
          - { label: Polite, value: polite }

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Extra small, value: extra-small }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extra-large }
          - { label: Huge, value: huge }
      - name: label
        type: string
        label: Label
      - name: labelPosition
        type: string
        label: Label Position
        options:
          - { label: Above, value: above }
          - { label: Below, value: below }
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Primary, value: primary }
          - { label: Inverted, value: inverted }

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar value={0.5} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: thickness
        type: string
        label: Thickness
        options:
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rounded, value: rounded }
          - { label: Square, value: square }
      - name: color
        type: string
        label: Color
        options:
          - { label: Brand, value: brand }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Success, value: success }

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: |
      <Skeleton>
          <SkeletonItem />
        </Skeleton>
    props:
      - name: children
        type: expression
        label: Content
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Wave, value: wave }
          - { label: Pulse, value: pulse }
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Opaque, value: opaque }
          - { label: Translucent, value: translucent }

  - label: Toast
    tagName: Toast
    category: Feedback
    description: Normally dispatched via the Toaster + useToastController; this static snippet shows the markup.
    snippet: |
      <Toast>
          <ToastTitle>Title</ToastTitle>
          <ToastBody>Message body</ToastBody>
        </Toast>
    props:
      - name: children
        type: expression
        label: Content
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Inverted, value: inverted }

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip content="Tooltip text" relationship="label">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: content
        type: string
        label: Content
      - name: relationship
        type: string
        label: Relationship
        options:
          - { label: Label, value: label }
          - { label: Description, value: description }
          - { label: Inaccessible, value: inaccessible }
      - name: positioning
        type: string
        label: Positioning
        options:
          - { label: Above, value: above }
          - { label: Below, value: below }
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: withArrow
        type: boolean
        label: With Arrow

  # ============================ Navigation ============================
  - label: TabList
    tagName: TabList
    category: Navigation
    snippet: |
      <TabList>
          <Tab value="a">Tab A</Tab>
          <Tab value="b">Tab B</Tab>
        </TabList>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Transparent, value: transparent }
          - { label: Subtle, value: subtle }
          - { label: Subtle circular, value: subtle-circular }
          - { label: Filled circular, value: filled-circular }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: vertical
        type: boolean
        label: Vertical
      - name: reserveSelectedTabSpace
        type: boolean
        label: Reserve Selected Tab Space

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab value="a">Tab</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [HomeRegular, SettingsRegular, PersonRegular, MailRegular]
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb>
          <BreadcrumbItem>
            <BreadcrumbButton>Home</BreadcrumbButton>
          </BreadcrumbItem>
          <BreadcrumbDivider />
          <BreadcrumbItem>
            <BreadcrumbButton current>Current</BreadcrumbButton>
          </BreadcrumbItem>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Items
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: BreadcrumbItem
    tagName: BreadcrumbItem
    category: Navigation
    snippet: |
      <BreadcrumbItem>
          <BreadcrumbButton>Page</BreadcrumbButton>
        </BreadcrumbItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: current
        type: boolean
        label: Current

  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu>
          <MenuTrigger disableButtonEnhancement>
            <MenuButton>Open menu</MenuButton>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              <MenuItem>New</MenuItem>
              <MenuItem>Open</MenuItem>
            </MenuList>
          </MenuPopover>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content
      - name: openOnHover
        type: boolean
        label: Open On Hover
      - name: openOnContext
        type: boolean
        label: Open On Context

  - label: MenuItem
    tagName: MenuItem
    category: Navigation
    snippet: <MenuItem>Item</MenuItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [AddRegular, EditRegular, DeleteRegular, CopyRegular, ShareRegular]
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: Toolbar
    tagName: Toolbar
    category: Navigation
    snippet: |
      <Toolbar>
          <ToolbarButton>One</ToolbarButton>
          <ToolbarDivider />
          <ToolbarButton>Two</ToolbarButton>
        </Toolbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: vertical
        type: boolean
        label: Vertical

  # ============================ Overlays ============================
  - label: Dialog
    tagName: Dialog
    category: Overlays
    snippet: |
      <Dialog>
          <DialogTrigger disableButtonEnhancement>
            <Button>Open dialog</Button>
          </DialogTrigger>
          <DialogSurface>
            <DialogBody>
              <DialogTitle>Dialog title</DialogTitle>
              <DialogContent>Dialog content goes here.</DialogContent>
              <DialogActions>
                <DialogTrigger disableButtonEnhancement>
                  <Button appearance="secondary">Close</Button>
                </DialogTrigger>
                <Button appearance="primary">Confirm</Button>
              </DialogActions>
            </DialogBody>
          </DialogSurface>
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: modalType
        type: string
        label: Modal Type
        options:
          - { label: Modal, value: modal }
          - { label: Non-modal, value: non-modal }
          - { label: Alert, value: alert }

  - label: DialogSurface
    tagName: DialogSurface
    category: Overlays
    snippet: |
      <DialogSurface>
          <DialogBody>
            <DialogTitle>Title</DialogTitle>
            <DialogContent>Content</DialogContent>
          </DialogBody>
        </DialogSurface>
    props:
      - name: children
        type: expression
        label: Content

  - label: DialogTitle
    tagName: DialogTitle
    category: Overlays
    snippet: <DialogTitle>Title</DialogTitle>
    props:
      - name: children
        type: expression
        label: Text

  - label: DialogBody
    tagName: DialogBody
    category: Overlays
    snippet: |
      <DialogBody>
          <DialogTitle>Title</DialogTitle>
          <DialogContent>Content</DialogContent>
        </DialogBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: DialogContent
    tagName: DialogContent
    category: Overlays
    snippet: <DialogContent>Content</DialogContent>
    props:
      - name: children
        type: expression
        label: Content

  - label: DialogActions
    tagName: DialogActions
    category: Overlays
    snippet: |
      <DialogActions>
          <Button appearance="secondary">Cancel</Button>
          <Button appearance="primary">Confirm</Button>
        </DialogActions>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: fluid
        type: boolean
        label: Fluid

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover>
          <PopoverTrigger disableButtonEnhancement>
            <Button>Open popover</Button>
          </PopoverTrigger>
          <PopoverSurface>Popover content goes here.</PopoverSurface>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: positioning
        type: string
        label: Positioning
        options:
          - { label: Above, value: above }
          - { label: Below, value: below }
          - { label: Before, value: before }
          - { label: After, value: after }
      - name: withArrow
        type: boolean
        label: With Arrow
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: appearance
        type: string
        label: Appearance
        options:
          - { label: Brand, value: brand }
          - { label: Inverted, value: inverted }

  - label: Drawer
    tagName: Drawer
    category: Overlays
    snippet: |
      <Drawer type="inline" open position="start">
          <DrawerHeader>
            <DrawerHeaderTitle>Navigation</DrawerHeaderTitle>
          </DrawerHeader>
          <DrawerBody>Drawer content goes here.</DrawerBody>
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
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Bottom, value: bottom }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Full, value: full }
      - name: type
        type: string
        label: Type
        options:
          - { label: Overlay, value: overlay }
          - { label: Inline, value: inline }
`;
