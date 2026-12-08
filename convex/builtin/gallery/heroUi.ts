export const HERO_UI_YAML = `name: HeroUI
# HeroUI (successor to NextUI). Tailwind-based; we enable the Tailwind Play
# CDN so utility classes resolve at runtime. HeroUIProvider supplies the
# theme context. NOTE: HeroUI's full styling relies on its Tailwind plugin
# — without the plugin you lose token-driven colors, so a real project
# should precompile its CSS and list it under \`stylesheets\` instead.
#
# Cross-cutting props recur across the library: color
# (default/primary/secondary/success/warning/danger), size (sm/md/lg), and
# radius (none/sm/md/lg/full). Compound parts (Card*, Modal*, Drawer*,
# Table*, Dropdown*, Navbar*, Popover*) are separate named exports and each
# appears in \`scope\`. Modal/Drawer/Dropdown are interaction-driven
# (useDisclosure) — they ship as static snippet templates shown open, and
# Toast (addToast) is omitted since it has no placeable JSX form.
source:
  npm: "@heroui/react"
  version: "2.8.6"

# Precompiled HeroUI theme CSS (the \`heroui()\` Tailwind plugin output, which
# the Play CDN can't run). Regenerate with scripts/regen-plugin-css.sh.
stylesheets:
  - "/builtin-css/heroui.css"

scope:
  - HeroUIProvider
  # Buttons
  - Button
  - ButtonGroup
  # Layout
  - Spacer
  - Divider
  - ScrollShadow
  # Forms
  - Input
  - Textarea
  - Select
  - SelectItem
  - Autocomplete
  - AutocompleteItem
  - NumberInput
  - Checkbox
  - CheckboxGroup
  - Radio
  - RadioGroup
  - Switch
  - Slider
  - InputOtp
  - Form
  - DateInput
  - DatePicker
  - DateRangePicker
  - TimeInput
  - Calendar
  - RangeCalendar
  # Data display
  - Avatar
  - AvatarGroup
  - Badge
  - Card
  - CardHeader
  - CardBody
  - CardFooter
  - Chip
  - Code
  - Image
  - Kbd
  - Snippet
  - Table
  - TableHeader
  - TableColumn
  - TableBody
  - TableRow
  - TableCell
  - User
  # Feedback
  - Spinner
  - Progress
  - CircularProgress
  - Skeleton
  - Alert
  # Navigation
  - Link
  - Tabs
  - Tab
  - Breadcrumbs
  - BreadcrumbItem
  - Pagination
  - Navbar
  - NavbarBrand
  - NavbarContent
  - NavbarItem
  - Listbox
  - ListboxItem
  - Accordion
  - AccordionItem
  # Overlay
  - Modal
  - ModalContent
  - ModalHeader
  - ModalBody
  - ModalFooter
  - Drawer
  - DrawerContent
  - DrawerHeader
  - DrawerBody
  - DrawerFooter
  - Popover
  - PopoverTrigger
  - PopoverContent
  - Tooltip
  - Dropdown
  - DropdownTrigger
  - DropdownMenu
  - DropdownItem

scopeNamespace: HeroUI

providers:
  - import: HeroUIProvider
    props: {}

tailwind:
  render:
    enabled: true

tokens:
  colors:
    default: "#71717a"
    primary: "#006FEE"
    secondary: "#7828C8"
    success: "#17C964"
    warning: "#F5A524"
    danger: "#F31260"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    docsUrl: "https://www.heroui.com/docs/components/button"
    snippet: <Button color="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
          - { label: Shadow, value: shadow }
          - { label: Ghost, value: ghost }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
        options:
          - { label: None, value: none }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: Full, value: full }
      - name: startContent
        type: expression
        label: Start content
      - name: isLoading
        type: boolean
        label: Loading
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: fullWidth
        type: boolean
        label: Full width

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button>One</Button>
          <Button>Two</Button>
          <Button>Three</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius

  # ============================ Layout ============================
  - label: Spacer
    tagName: Spacer
    category: Containers
    snippet: <Spacer y={4} />
    props:
      - name: x
        type: number
        label: X
      - name: y
        type: number
        label: Y

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: ScrollShadow
    tagName: ScrollShadow
    category: Containers
    description: Scrollable container that fades content at the scroll edges.
    snippet: |
      <ScrollShadow className="h-[200px]">
          <p>Long scrollable content…</p>
        </ScrollShadow>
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
      - name: hideScrollBar
        type: boolean
        label: Hide scrollbar

  # ============================ Forms ============================
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input label="Email" placeholder="you@example.com" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Email, value: email }
          - { label: Password, value: password }
          - { label: Number, value: number }
          - { label: Search, value: search }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
      - name: isClearable
        type: boolean
        label: Clearable
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isInvalid
        type: boolean
        label: Invalid

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea label="Notes" placeholder="Enter your notes" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: minRows
        type: number
        label: Min rows
      - name: maxRows
        type: number
        label: Max rows
      - name: disableAutosize
        type: boolean
        label: Disable autosize
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select label="Favorite Animal" placeholder="Select an animal">
          <SelectItem key="cat">Cat</SelectItem>
          <SelectItem key="dog">Dog</SelectItem>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: selectionMode
        type: string
        label: Selection mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: SelectItem
    tagName: SelectItem
    category: Forms
    snippet: <SelectItem key="value">Option</SelectItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: key
        type: string
        label: Key

  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: |
      <Autocomplete label="Favorite Animal" placeholder="Search an animal">
          <AutocompleteItem key="cat">Cat</AutocompleteItem>
          <AutocompleteItem key="dog">Dog</AutocompleteItem>
        </Autocomplete>
    props:
      - name: children
        type: expression
        label: Options
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: AutocompleteItem
    tagName: AutocompleteItem
    category: Forms
    snippet: <AutocompleteItem key="value">Option</AutocompleteItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: key
        type: string
        label: Key

  - label: NumberInput
    tagName: NumberInput
    category: Forms
    snippet: <NumberInput label="Amount" placeholder="0" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: minValue
        type: number
        label: Min value
      - name: maxValue
        type: number
        label: Max value
      - name: step
        type: number
        label: Step
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox defaultSelected>I accept</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
      - name: isSelected
        type: boolean
        label: Selected
      - name: isIndeterminate
        type: boolean
        label: Indeterminate
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    snippet: |
      <CheckboxGroup label="Select cities" defaultValue={['buenos-aires']}>
          <Checkbox value="buenos-aires">Buenos Aires</Checkbox>
          <Checkbox value="sydney">Sydney</Checkbox>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="opt">Option</Radio>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup label="Select your plan" defaultValue="free">
          <Radio value="free">Free</Radio>
          <Radio value="pro">Pro</Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch defaultSelected>Enable notifications</Switch>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: startContent
        type: expression
        label: Start content
      - name: endContent
        type: expression
        label: End content
      - name: isSelected
        type: boolean
        label: Selected
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider label="Volume" defaultValue={50} />
    props:
      - name: label
        type: string
        label: Label
      - name: minValue
        type: number
        label: Min
      - name: maxValue
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: color
        type: string
        label: Color
        options:
          - { label: Foreground, value: foreground }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: showSteps
        type: boolean
        label: Show steps
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: InputOtp
    tagName: InputOtp
    category: Forms
    snippet: <InputOtp length={4} />
    props:
      - name: length
        type: number
        label: Length
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form className="flex flex-col gap-4">
          <Input label="Email" name="email" />
          <Button type="submit" color="primary">Submit</Button>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: validationBehavior
        type: string
        label: Validation behavior
        options:
          - { label: Native, value: native }
          - { label: Aria, value: aria }

  - label: DateInput
    tagName: DateInput
    category: Forms
    snippet: <DateInput label="Birth date" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: <DatePicker label="Event date" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DateRangePicker
    tagName: DateRangePicker
    category: Forms
    snippet: <DateRangePicker label="Stay duration" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: TimeInput
    tagName: TimeInput
    category: Forms
    snippet: <TimeInput label="Event time" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Flat, value: flat }
          - { label: Bordered, value: bordered }
          - { label: Faded, value: faded }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size

  - label: Calendar
    tagName: Calendar
    category: Forms
    snippet: <Calendar aria-label="Date" />
    props:
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: visibleMonths
        type: number
        label: Visible months

  - label: RangeCalendar
    tagName: RangeCalendar
    category: Forms
    snippet: <RangeCalendar aria-label="Date range" />
    props:
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: visibleMonths
        type: number
        label: Visible months

  # ============================ Data display ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="DW" />
    props:
      - name: name
        type: string
        label: Initials
      - name: src
        type: string
        label: Image
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
      - name: isBordered
        type: boolean
        label: Bordered

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup max={3}>
          <Avatar name="A" />
          <Avatar name="B" />
          <Avatar name="C" />
          <Avatar name="D" />
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: max
        type: number
        label: Max
      - name: size
        type: string
        label: Size
      - name: isBordered
        type: boolean
        label: Bordered

  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: |
      <Badge color="danger" content="5">
          <Avatar name="DW" />
        </Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: content
        type: string
        label: Count
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
          - { label: Shadow, value: shadow }
      - name: size
        type: string
        label: Size
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top right, value: top-right }
          - { label: Top left, value: top-left }
          - { label: Bottom right, value: bottom-right }
          - { label: Bottom left, value: bottom-left }
      - name: isInvisible
        type: boolean
        label: Invisible

  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card>
          <CardHeader>Title</CardHeader>
          <CardBody>Body content</CardBody>
          <CardFooter>Footer</CardFooter>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: shadow
        type: string
        label: Shadow
        options:
          - { label: None, value: none }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
        options:
          - { label: None, value: none }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isBlurred
        type: boolean
        label: Blurred
      - name: isHoverable
        type: boolean
        label: Hoverable
      - name: isPressable
        type: boolean
        label: Pressable

  - label: CardHeader
    tagName: CardHeader
    category: Containers
    snippet: <CardHeader>Header</CardHeader>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardBody
    tagName: CardBody
    category: Containers
    snippet: <CardBody>Body</CardBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardFooter
    tagName: CardFooter
    category: Containers
    snippet: <CardFooter>Footer</CardFooter>
    props:
      - name: children
        type: expression
        label: Content

  - label: Chip
    tagName: Chip
    category: Feedback
    snippet: <Chip color="primary">Tag</Chip>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
          - { label: Shadow, value: shadow }
          - { label: Dot, value: dot }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
      - name: startContent
        type: expression
        label: Start content

  - label: Code
    tagName: Code
    category: Feedback
    snippet: <Code color="primary">npm install</Code>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://placehold.co/300x200" alt="Placeholder" width={300} height={200} />
    props:
      - name: src
        type: string
        label: Image
      - name: alt
        type: string
        label: Alt text
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: radius
        type: string
        label: Radius
      - name: isBlurred
        type: boolean
        label: Blurred
      - name: isZoomed
        type: boolean
        label: Zoomed

  - label: Kbd
    tagName: Kbd
    category: Feedback
    snippet: <Kbd keys={['command']}>K</Kbd>
    props:
      - name: children
        type: expression
        label: Content
      - name: keys
        type: expression
        label: Keys

  - label: Snippet
    tagName: Snippet
    category: Feedback
    snippet: <Snippet>npm install @heroui/react</Snippet>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Flat, value: flat }
          - { label: Shadow, value: shadow }
      - name: size
        type: string
        label: Size
      - name: symbol
        type: string
        label: Symbol

  - label: Table
    tagName: Table
    category: Tables
    snippet: |
      <Table aria-label="Example table">
          <TableHeader>
            <TableColumn>NAME</TableColumn>
            <TableColumn>ROLE</TableColumn>
          </TableHeader>
          <TableBody>
            <TableRow key="1">
              <TableCell>Tony Reichert</TableCell>
              <TableCell>CEO</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: selectionMode
        type: string
        label: Selection mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: isStriped
        type: boolean
        label: Striped
      - name: removeWrapper
        type: boolean
        label: Remove wrapper

  - label: TableHeader
    tagName: TableHeader
    category: Tables
    snippet: |
      <TableHeader>
          <TableColumn>NAME</TableColumn>
          <TableColumn>ROLE</TableColumn>
        </TableHeader>
    props:
      - name: children
        type: expression
        label: Columns

  - label: TableColumn
    tagName: TableColumn
    category: Tables
    snippet: <TableColumn>COLUMN</TableColumn>
    props:
      - name: children
        type: expression
        label: Content

  - label: TableBody
    tagName: TableBody
    category: Tables
    snippet: |
      <TableBody>
          <TableRow key="1">
            <TableCell>Cell</TableCell>
          </TableRow>
        </TableBody>
    props:
      - name: children
        type: expression
        label: Rows

  - label: TableRow
    tagName: TableRow
    category: Tables
    snippet: |
      <TableRow key="1">
          <TableCell>Cell</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Cells

  - label: TableCell
    tagName: TableCell
    category: Tables
    snippet: <TableCell>Cell</TableCell>
    props:
      - name: children
        type: expression
        label: Content

  - label: User
    tagName: User
    category: Data
    snippet: |
      <User name="Jane Doe" description="Product Designer" avatarProps={{ name: 'JD' }} />
    props:
      - name: name
        type: string
        label: Name
      - name: description
        type: string
        label: Description
      - name: avatarProps
        type: expression
        label: Avatar props

  # ============================ Feedback ============================
  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner label="Loading..." />
    props:
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Simple, value: simple }
          - { label: Gradient, value: gradient }
          - { label: Wave, value: wave }
          - { label: Dots, value: dots }
          - { label: Spinner, value: spinner }

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress aria-label="Loading" value={65} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: number
        label: Value
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: radius
        type: string
        label: Radius
      - name: isIndeterminate
        type: boolean
        label: Indeterminate
      - name: isStriped
        type: boolean
        label: Striped
      - name: showValueLabel
        type: boolean
        label: Show value label

  - label: CircularProgress
    tagName: CircularProgress
    category: Feedback
    snippet: <CircularProgress aria-label="Loading" value={70} />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: number
        label: Value
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: showValueLabel
        type: boolean
        label: Show value label

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton className="rounded-lg"><div className="h-12 w-full" /></Skeleton>
    props:
      - name: children
        type: expression
        label: Content
      - name: isLoaded
        type: boolean
        label: Loaded

  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert color="primary" title="Heads up" description="This is an alert." />
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
      - name: radius
        type: string
        label: Radius
      - name: isClosable
        type: boolean
        label: Closable

  # ============================ Navigation ============================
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
      - name: color
        type: string
        label: Color
        options:
          - { label: Foreground, value: foreground }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: underline
        type: string
        label: Underline
        options:
          - { label: None, value: none }
          - { label: Hover, value: hover }
          - { label: Always, value: always }
          - { label: Active, value: active }
          - { label: Focus, value: focus }
      - name: isExternal
        type: boolean
        label: External
      - name: isBlock
        type: boolean
        label: Block

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs aria-label="Options">
          <Tab key="photos" title="Photos">Photos content</Tab>
          <Tab key="music" title="Music">Music content</Tab>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Underlined, value: underlined }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Start, value: start }
          - { label: End, value: end }
      - name: isVertical
        type: boolean
        label: Vertical

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab key="tab" title="Tab">Content</Tab>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: key
        type: string
        label: Key
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <BreadcrumbItem>Home</BreadcrumbItem>
          <BreadcrumbItem>Music</BreadcrumbItem>
          <BreadcrumbItem>Artist</BreadcrumbItem>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
      - name: color
        type: string
        label: Color
        options:
          - { label: Foreground, value: foreground }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: underline
        type: string
        label: Underline
        options:
          - { label: None, value: none }
          - { label: Hover, value: hover }
          - { label: Always, value: always }

  - label: BreadcrumbItem
    tagName: BreadcrumbItem
    category: Navigation
    snippet: <BreadcrumbItem href="#">Item</BreadcrumbItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: isCurrent
        type: boolean
        label: Current

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination total={10} initialPage={1} />
    props:
      - name: total
        type: number
        label: Total
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
      - name: showControls
        type: boolean
        label: Show controls
      - name: isCompact
        type: boolean
        label: Compact

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar isBordered>
          <NavbarBrand>HeroUI</NavbarBrand>
          <NavbarContent justify="center">
            <NavbarItem><Link href="#">Features</Link></NavbarItem>
            <NavbarItem isActive><Link href="#">Pricing</Link></NavbarItem>
          </NavbarContent>
          <NavbarContent justify="end">
            <NavbarItem><Button color="primary">Sign Up</Button></NavbarItem>
          </NavbarContent>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: maxWidth
        type: string
        label: Max width
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: 2xl, value: 2xl }
          - { label: Full, value: full }
      - name: isBordered
        type: boolean
        label: Bordered
      - name: isBlurred
        type: boolean
        label: Blurred
      - name: position
        type: string
        label: Position
        options:
          - { label: Static, value: static }
          - { label: Sticky, value: sticky }

  - label: NavbarBrand
    tagName: NavbarBrand
    category: Navigation
    snippet: <NavbarBrand>Brand</NavbarBrand>
    props:
      - name: children
        type: expression
        label: Content

  - label: NavbarContent
    tagName: NavbarContent
    category: Navigation
    snippet: |
      <NavbarContent justify="center">
          <NavbarItem><Link href="#">Item</Link></NavbarItem>
        </NavbarContent>
    props:
      - name: children
        type: expression
        label: Content
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: NavbarItem
    tagName: NavbarItem
    category: Navigation
    snippet: <NavbarItem><Link href="#">Item</Link></NavbarItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: isActive
        type: boolean
        label: Active

  - label: Listbox
    tagName: Listbox
    category: Navigation
    snippet: |
      <Listbox aria-label="Actions">
          <ListboxItem key="new">New file</ListboxItem>
          <ListboxItem key="copy">Copy link</ListboxItem>
          <ListboxItem key="delete" color="danger">Delete file</ListboxItem>
        </Listbox>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
          - { label: Shadow, value: shadow }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: selectionMode
        type: string
        label: Selection mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: ListboxItem
    tagName: ListboxItem
    category: Navigation
    snippet: <ListboxItem key="item">Item</ListboxItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: key
        type: string
        label: Key
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: startContent
        type: expression
        label: Start content

  - label: Accordion
    tagName: Accordion
    category: Navigation
    snippet: |
      <Accordion>
          <AccordionItem key="1" title="Accordion 1">Content 1</AccordionItem>
          <AccordionItem key="2" title="Accordion 2">Content 2</AccordionItem>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Light, value: light }
          - { label: Shadow, value: shadow }
          - { label: Bordered, value: bordered }
          - { label: Splitted, value: splitted }
      - name: selectionMode
        type: string
        label: Selection mode
        options:
          - { label: None, value: none }
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: isCompact
        type: boolean
        label: Compact
      - name: showDivider
        type: boolean
        label: Show divider

  - label: AccordionItem
    tagName: AccordionItem
    category: Navigation
    snippet: <AccordionItem key="1" title="Section">Content</AccordionItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: startContent
        type: expression
        label: Start content

  # ============================ Overlay ============================
  - label: Modal
    tagName: Modal
    category: Overlay
    description: Dialog overlay. Uses useDisclosure in practice — shown open here as a static template.
    snippet: |
      <Modal isOpen={true}>
          <ModalContent>
            <ModalHeader>Modal Title</ModalHeader>
            <ModalBody>Modal body content goes here.</ModalBody>
            <ModalFooter>
              <Button color="danger" variant="light">Close</Button>
              <Button color="primary">Action</Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: 2xl, value: 2xl }
          - { label: 3xl, value: 3xl }
          - { label: 4xl, value: 4xl }
          - { label: 5xl, value: 5xl }
          - { label: Full, value: full }
      - name: radius
        type: string
        label: Radius
        options:
          - { label: None, value: none }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Auto, value: auto }
          - { label: Center, value: center }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: backdrop
        type: string
        label: Backdrop
        options:
          - { label: Transparent, value: transparent }
          - { label: Opaque, value: opaque }
          - { label: Blur, value: blur }
      - name: isOpen
        type: boolean
        label: Open

  - label: ModalContent
    tagName: ModalContent
    category: Overlay
    snippet: |
      <ModalContent>
          <ModalHeader>Title</ModalHeader>
          <ModalBody>Body</ModalBody>
        </ModalContent>
    props:
      - name: children
        type: expression
        label: Content

  - label: ModalHeader
    tagName: ModalHeader
    category: Overlay
    snippet: <ModalHeader>Title</ModalHeader>
    props:
      - name: children
        type: expression
        label: Content

  - label: ModalBody
    tagName: ModalBody
    category: Overlay
    snippet: <ModalBody>Body content</ModalBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: ModalFooter
    tagName: ModalFooter
    category: Overlay
    snippet: <ModalFooter><Button color="primary">Action</Button></ModalFooter>
    props:
      - name: children
        type: expression
        label: Content

  - label: Drawer
    tagName: Drawer
    category: Overlay
    snippet: |
      <Drawer isOpen={true}>
          <DrawerContent>
            <DrawerHeader>Drawer Title</DrawerHeader>
            <DrawerBody>Drawer body content.</DrawerBody>
            <DrawerFooter>
              <Button color="primary">Action</Button>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: Full, value: full }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: backdrop
        type: string
        label: Backdrop
        options:
          - { label: Transparent, value: transparent }
          - { label: Opaque, value: opaque }
          - { label: Blur, value: blur }
      - name: isOpen
        type: boolean
        label: Open

  - label: Popover
    tagName: Popover
    category: Overlay
    snippet: |
      <Popover placement="bottom">
          <PopoverTrigger>
            <Button>Open Popover</Button>
          </PopoverTrigger>
          <PopoverContent>
            <div className="px-1 py-2">Popover content</div>
          </PopoverContent>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: placement
        type: string
        label: Placement
      - name: backdrop
        type: string
        label: Backdrop
        options:
          - { label: Transparent, value: transparent }
          - { label: Opaque, value: opaque }
          - { label: Blur, value: blur }

  - label: Tooltip
    tagName: Tooltip
    category: Overlay
    snippet: |
      <Tooltip content="I am a tooltip">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Target
      - name: content
        type: string
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: size
        type: string
        label: Size
      - name: radius
        type: string
        label: Radius
      - name: placement
        type: string
        label: Placement
      - name: showArrow
        type: boolean
        label: Show arrow

  - label: Dropdown
    tagName: Dropdown
    category: Overlay
    snippet: |
      <Dropdown>
          <DropdownTrigger>
            <Button variant="bordered">Open Menu</Button>
          </DropdownTrigger>
          <DropdownMenu aria-label="Actions">
            <DropdownItem key="new">New file</DropdownItem>
            <DropdownItem key="copy">Copy link</DropdownItem>
            <DropdownItem key="delete" color="danger">Delete file</DropdownItem>
          </DropdownMenu>
        </Dropdown>
    props:
      - name: children
        type: expression
        label: Content
      - name: placement
        type: string
        label: Placement
      - name: backdrop
        type: string
        label: Backdrop
        options:
          - { label: Transparent, value: transparent }
          - { label: Opaque, value: opaque }
          - { label: Blur, value: blur }

  - label: DropdownTrigger
    tagName: DropdownTrigger
    category: Overlay
    snippet: |
      <DropdownTrigger>
          <Button>Open</Button>
        </DropdownTrigger>
    props:
      - name: children
        type: expression
        label: Content

  - label: DropdownMenu
    tagName: DropdownMenu
    category: Overlay
    snippet: |
      <DropdownMenu aria-label="Actions">
          <DropdownItem key="new">New</DropdownItem>
        </DropdownMenu>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Bordered, value: bordered }
          - { label: Light, value: light }
          - { label: Flat, value: flat }
          - { label: Faded, value: faded }
          - { label: Shadow, value: shadow }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }

  - label: DropdownItem
    tagName: DropdownItem
    category: Overlay
    snippet: <DropdownItem key="item">Item</DropdownItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: key
        type: string
        label: Key
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: startContent
        type: expression
        label: Start content
      - name: description
        type: string
        label: Description
`;
