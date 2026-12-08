export const REACT_ARIA_YAML = `name: React Aria Components
# Adobe's React Aria Components — unstyled, fully accessible primitives.
# Ships with no styles, so the global CSS below provides a minimal visual
# baseline to keep previews readable. Roster verified against the
# react-aria-components@1.6.0 source tree
# (packages/react-aria-components/src/index.ts at tag
# react-aria-components@1.6.0).
source:
  npm: "react-aria-components"
  version: "1.18.0"

scope:
  - Button
  - ToggleButton
  - ToggleButtonGroup
  - Checkbox
  - CheckboxGroup
  - Switch
  - Radio
  - RadioGroup
  - TextField
  - TextArea
  - Input
  - Label
  - FieldError
  - Form
  - Group
  - NumberField
  - SearchField
  - Slider
  - SliderTrack
  - SliderThumb
  - SliderOutput
  - Select
  - SelectValue
  - ListBox
  - ListBoxItem
  - ListBoxSection
  - ComboBox
  - Menu
  - MenuTrigger
  - MenuItem
  - SubmenuTrigger
  - MenuSection
  - Popover
  - Dialog
  - DialogTrigger
  - Modal
  - ModalOverlay
  - Tooltip
  - TooltipTrigger
  - Tabs
  - TabList
  - Tab
  - TabPanel
  - Table
  - TableHeader
  - TableBody
  - Column
  - Row
  - Cell
  - GridList
  - GridListItem
  - Calendar
  - RangeCalendar
  - CalendarGrid
  - CalendarCell
  - DateField
  - DateInput
  - DateSegment
  - TimeField
  - DatePicker
  - DateRangePicker
  - Breadcrumbs
  - Breadcrumb
  - Link
  - TagGroup
  - TagList
  - Tag
  - ProgressBar
  - Meter
  - Disclosure
  - DisclosureGroup
  - DisclosurePanel
  - Toolbar
  - Separator
  - Heading
  - Header
  - Text
  - ColorArea
  - ColorSlider
  - ColorField
  - ColorPicker
  - ColorSwatch
  - ColorSwatchPicker
  - ColorSwatchPickerItem
  - ColorThumb
  - ColorWheel
  - ColorWheelTrack
  - DropZone
  - FileTrigger

scopeNamespace: Aria

globalCss: |
  [data-rac] { box-sizing: border-box; }
  button { cursor: pointer; font: inherit; padding: 0.4rem 0.9rem; background: #3b82f6;
    color: white; border: 1px solid transparent; border-radius: 6px; }
  button[data-disabled] { opacity: 0.5; cursor: default; }
  input, textarea { padding: 0.4rem 0.5rem; border: 1px solid #d1d5db; border-radius: 6px;
    font: inherit; }
  .react-aria-Label { display: block; font-weight: 600; font-size: 0.875rem; margin-bottom: 0.25rem; }
  .react-aria-FieldError { color: #dc2626; font-size: 0.8125rem; margin-top: 0.25rem; }
  [data-rac] .react-aria-Popover, [data-rac] .react-aria-Modal {
    background: white; border: 1px solid #e5e7eb; border-radius: 8px; padding: 0.75rem;
    box-shadow: 0 10px 30px rgba(0,0,0,0.18); }
  [data-rac] .react-aria-ModalOverlay { position: fixed; inset: 0; background: rgba(0,0,0,0.4);
    display: flex; align-items: center; justify-content: center; }
  [data-rac] .react-aria-ListBox, [data-rac] .react-aria-Menu, [data-rac] .react-aria-GridList {
    list-style: none; margin: 0; padding: 0.25rem; }
  [data-rac] .react-aria-ListBoxItem, [data-rac] .react-aria-MenuItem,
  [data-rac] .react-aria-GridListItem {
    padding: 0.35rem 0.6rem; border-radius: 4px; cursor: pointer; }
  [data-rac] .react-aria-ListBoxItem[data-selected],
  [data-rac] .react-aria-MenuItem[data-focused] {
    background: #3b82f6; color: white; }
  [data-rac] .react-aria-Tab { padding: 0.5rem 1rem; cursor: pointer; }
  [data-rac] .react-aria-Tab[data-selected] { border-bottom: 2px solid #3b82f6; }
  [data-rac] .react-aria-TabList { display: flex; gap: 0.25rem; border-bottom: 1px solid #e5e7eb; }
  [data-rac] .react-aria-SliderTrack { height: 6px; background: #e5e7eb; border-radius: 9999px;
    position: relative; }
  [data-rac] .react-aria-SliderThumb { width: 16px; height: 16px; background: white;
    border: 2px solid #3b82f6; border-radius: 50%; }
  [data-rac] .react-aria-ProgressBar, [data-rac] .react-aria-Meter { display: block; }

components:
  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: An accessible push button.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Button.html
    snippet: <Button>Press me</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: type
        type: string
        label: Type
        options:
          - { label: Button, value: button }
          - { label: Submit, value: submit }
          - { label: Reset, value: reset }

  - label: ToggleButton
    tagName: ToggleButton
    category: Buttons
    description: A two-state button that can be pressed or unpressed.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ToggleButton.html
    snippet: <ToggleButton>Toggle</ToggleButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: defaultSelected
        type: boolean
        label: Default Selected
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: ToggleButtonGroup
    tagName: ToggleButtonGroup
    category: Buttons
    description: A group of related toggle buttons.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ToggleButtonGroup.html
    snippet: |
      <ToggleButtonGroup defaultSelectedKeys={['bold']}>
          <ToggleButton id="bold">B</ToggleButton>
          <ToggleButton id="italic">I</ToggleButton>
          <ToggleButton id="underline">U</ToggleButton>
        </ToggleButtonGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }
      - name: isDisabled
        type: boolean
        label: Disabled

  # --- Forms ---
  - label: TextField
    tagName: TextField
    category: Forms
    description: A text input with an associated label.
    docsUrl: https://react-spectrum.adobe.com/react-aria/TextField.html
    snippet: |
      <TextField>
          <Label>Name</Label>
          <Input />
          <FieldError />
        </TextField>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isRequired
        type: boolean
        label: Required
      - name: isReadOnly
        type: boolean
        label: Read Only

  - label: TextArea
    tagName: TextArea
    category: Forms
    description: A multi-line text input. Use inside a TextField.
    docsUrl: https://react-spectrum.adobe.com/react-aria/TextField.html
    snippet: |
      <TextField>
          <Label>Message</Label>
          <TextArea />
        </TextField>
    props:
      - name: rows
        type: number
        label: Rows
      - name: placeholder
        type: string
        label: Placeholder

  - label: Input
    tagName: Input
    category: Forms
    description: A styled native input. Used inside TextField, SearchField, etc.
    docsUrl: https://react-spectrum.adobe.com/react-aria/TextField.html
    snippet: <Input placeholder="Type here" />
    props:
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

  - label: Form
    tagName: Form
    category: Forms
    description: A form container with React Aria validation support.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Form.html
    snippet: |
      <Form>
          <TextField name="email" isRequired>
            <Label>Email</Label>
            <Input type="email" />
            <FieldError />
          </TextField>
          <Button type="submit">Submit</Button>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: validationBehavior
        type: string
        label: Validation Behavior
        options:
          - { label: Native, value: native }
          - { label: ARIA, value: aria }

  - label: Group
    tagName: Group
    category: Forms
    description: A generic container that groups related elements.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Group.html
    snippet: |
      <Group>
          <Input placeholder="First" />
          <Input placeholder="Last" />
        </Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A control that allows the user to toggle a value.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Checkbox.html
    snippet: <Checkbox>I agree</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: defaultSelected
        type: boolean
        label: Default Selected
      - name: isIndeterminate
        type: boolean
        label: Indeterminate
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    description: A group of checkboxes with a shared label.
    docsUrl: https://react-spectrum.adobe.com/react-aria/CheckboxGroup.html
    snippet: |
      <CheckboxGroup defaultValue={['a']}>
          <Label>Toppings</Label>
          <Checkbox value="a">Cheese</Checkbox>
          <Checkbox value="b">Mushroom</Checkbox>
          <Checkbox value="c">Onion</Checkbox>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isRequired
        type: boolean
        label: Required

  - label: Switch
    tagName: Switch
    category: Forms
    description: A toggle between an on and off state.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Switch.html
    snippet: <Switch>Notifications</Switch>
    props:
      - name: children
        type: expression
        label: Label
      - name: defaultSelected
        type: boolean
        label: Default Selected
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    description: A set of mutually exclusive radio options.
    docsUrl: https://react-spectrum.adobe.com/react-aria/RadioGroup.html
    snippet: |
      <RadioGroup defaultValue="standard">
          <Label>Shipping</Label>
          <Radio value="standard">Standard</Radio>
          <Radio value="express">Express</Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: NumberField
    tagName: NumberField
    category: Forms
    description: A numeric input with stepper buttons and formatting.
    docsUrl: https://react-spectrum.adobe.com/react-aria/NumberField.html
    snippet: |
      <NumberField defaultValue={5} minValue={0}>
          <Label>Quantity</Label>
          <Group>
            <Button slot="decrement">−</Button>
            <Input />
            <Button slot="increment">+</Button>
          </Group>
        </NumberField>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: number
        label: Default Value
      - name: minValue
        type: number
        label: Min
      - name: maxValue
        type: number
        label: Max
      - name: step
        type: number
        label: Step

  - label: SearchField
    tagName: SearchField
    category: Forms
    description: A text field optimised for search, with a clear button.
    docsUrl: https://react-spectrum.adobe.com/react-aria/SearchField.html
    snippet: |
      <SearchField>
          <Label>Search</Label>
          <Input />
          <Button>×</Button>
        </SearchField>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    description: Lets the user select a value or range within bounds.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Slider.html
    snippet: |
      <Slider defaultValue={40}>
          <Label>Opacity</Label>
          <SliderOutput />
          <SliderTrack>
            <SliderThumb />
          </SliderTrack>
        </Slider>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: number
        label: Default Value
      - name: minValue
        type: number
        label: Min
      - name: maxValue
        type: number
        label: Max
      - name: step
        type: number
        label: Step

  # --- Selection & pickers ---
  - label: Select
    tagName: Select
    category: Selection
    description: A dropdown control for selecting a single option.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Select.html
    snippet: |
      <Select>
          <Label>Framework</Label>
          <Button>
            <SelectValue />
            <span aria-hidden="true">▼</span>
          </Button>
          <Popover>
            <ListBox>
              <ListBoxItem id="react">React</ListBoxItem>
              <ListBoxItem id="vue">Vue</ListBoxItem>
              <ListBoxItem id="svelte">Svelte</ListBoxItem>
            </ListBox>
          </Popover>
        </Select>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: placeholder
        type: string
        label: Placeholder

  - label: ComboBox
    tagName: ComboBox
    category: Selection
    description: A text input paired with an autocomplete listbox.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ComboBox.html
    snippet: |
      <ComboBox>
          <Label>Fruit</Label>
          <Group>
            <Input />
            <Button>▼</Button>
          </Group>
          <Popover>
            <ListBox>
              <ListBoxItem id="apple">Apple</ListBoxItem>
              <ListBoxItem id="banana">Banana</ListBoxItem>
              <ListBoxItem id="cherry">Cherry</ListBoxItem>
            </ListBox>
          </Popover>
        </ComboBox>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: allowsCustomValue
        type: boolean
        label: Allows Custom Value

  - label: ListBox
    tagName: ListBox
    category: Selection
    description: A list of selectable options.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ListBox.html
    snippet: |
      <ListBox aria-label="Favourite" selectionMode="single">
          <ListBoxItem id="a">Aardvark</ListBoxItem>
          <ListBoxItem id="b">Kangaroo</ListBoxItem>
          <ListBoxItem id="c">Snake</ListBoxItem>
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

  - label: GridList
    tagName: GridList
    category: Selection
    description: A list with grid-style keyboard navigation and selection.
    docsUrl: https://react-spectrum.adobe.com/react-aria/GridList.html
    snippet: |
      <GridList aria-label="Files" selectionMode="multiple">
          <GridListItem id="a">README.md</GridListItem>
          <GridListItem id="b">index.ts</GridListItem>
          <GridListItem id="c">styles.css</GridListItem>
        </GridList>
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
    category: Selection
    description: A group of removable, selectable tags.
    docsUrl: https://react-spectrum.adobe.com/react-aria/TagGroup.html
    snippet: |
      <TagGroup selectionMode="multiple">
          <Label>Categories</Label>
          <TagList>
            <Tag id="news">News</Tag>
            <Tag id="travel">Travel</Tag>
            <Tag id="sports">Sports</Tag>
          </TagList>
        </TagGroup>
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

  # --- Date & time ---
  - label: Calendar
    tagName: Calendar
    category: Date & Time
    description: A calendar for selecting a single date.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Calendar.html
    snippet: |
      <Calendar aria-label="Event date">
          <header>
            <Button slot="previous">◀</Button>
            <Heading />
            <Button slot="next">▶</Button>
          </header>
          <CalendarGrid>
            {(date) => <CalendarCell date={date} />}
          </CalendarGrid>
        </Calendar>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RangeCalendar
    tagName: RangeCalendar
    category: Date & Time
    description: A calendar for selecting a contiguous date range.
    docsUrl: https://react-spectrum.adobe.com/react-aria/RangeCalendar.html
    snippet: |
      <RangeCalendar aria-label="Trip dates">
          <header>
            <Button slot="previous">◀</Button>
            <Heading />
            <Button slot="next">▶</Button>
          </header>
          <CalendarGrid>
            {(date) => <CalendarCell date={date} />}
          </CalendarGrid>
        </RangeCalendar>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DateField
    tagName: DateField
    category: Date & Time
    description: A text field for entering a date via editable segments.
    docsUrl: https://react-spectrum.adobe.com/react-aria/DateField.html
    snippet: |
      <DateField>
          <Label>Birth date</Label>
          <DateInput>
            {(segment) => <DateSegment segment={segment} />}
          </DateInput>
        </DateField>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: TimeField
    tagName: TimeField
    category: Date & Time
    description: A text field for entering a time via editable segments.
    docsUrl: https://react-spectrum.adobe.com/react-aria/TimeField.html
    snippet: |
      <TimeField>
          <Label>Event time</Label>
          <DateInput>
            {(segment) => <DateSegment segment={segment} />}
          </DateInput>
        </TimeField>
    props:
      - name: children
        type: expression
        label: Content
      - name: hourCycle
        type: number
        label: Hour Cycle

  - label: DatePicker
    tagName: DatePicker
    category: Date & Time
    description: A date field combined with a calendar popover.
    docsUrl: https://react-spectrum.adobe.com/react-aria/DatePicker.html
    snippet: |
      <DatePicker>
          <Label>Date</Label>
          <Group>
            <DateInput>
              {(segment) => <DateSegment segment={segment} />}
            </DateInput>
            <Button>📅</Button>
          </Group>
          <Popover>
            <Dialog>
              <Calendar>
                <header>
                  <Button slot="previous">◀</Button>
                  <Heading />
                  <Button slot="next">▶</Button>
                </header>
                <CalendarGrid>
                  {(date) => <CalendarCell date={date} />}
                </CalendarGrid>
              </Calendar>
            </Dialog>
          </Popover>
        </DatePicker>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DateRangePicker
    tagName: DateRangePicker
    category: Date & Time
    description: Two date fields plus a range calendar popover.
    docsUrl: https://react-spectrum.adobe.com/react-aria/DateRangePicker.html
    snippet: |
      <DateRangePicker>
          <Label>Trip dates</Label>
          <Group>
            <DateInput slot="start">
              {(segment) => <DateSegment segment={segment} />}
            </DateInput>
            <span aria-hidden="true">–</span>
            <DateInput slot="end">
              {(segment) => <DateSegment segment={segment} />}
            </DateInput>
            <Button>📅</Button>
          </Group>
          <Popover>
            <Dialog>
              <RangeCalendar>
                <header>
                  <Button slot="previous">◀</Button>
                  <Heading />
                  <Button slot="next">▶</Button>
                </header>
                <CalendarGrid>
                  {(date) => <CalendarCell date={date} />}
                </CalendarGrid>
              </RangeCalendar>
            </Dialog>
          </Popover>
        </DateRangePicker>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  # --- Navigation ---
  - label: Tabs
    tagName: Tabs
    category: Navigation
    description: Layered sections of content shown one panel at a time.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Tabs.html
    snippet: |
      <Tabs>
          <TabList aria-label="Sections">
            <Tab id="a">Account</Tab>
            <Tab id="b">Password</Tab>
          </TabList>
          <TabPanel id="a">Account settings</TabPanel>
          <TabPanel id="b">Password settings</TabPanel>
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

  - label: Menu
    tagName: MenuTrigger
    category: Navigation
    description: A button that opens a popover menu of actions.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Menu.html
    snippet: |
      <MenuTrigger>
          <Button>Options ▼</Button>
          <Popover>
            <Menu>
              <MenuItem id="edit">Edit</MenuItem>
              <MenuItem id="duplicate">Duplicate</MenuItem>
              <Separator />
              <MenuItem id="delete">Delete</MenuItem>
            </Menu>
          </Popover>
        </MenuTrigger>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    description: A hierarchy of links showing the current location.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Breadcrumbs.html
    snippet: |
      <Breadcrumbs>
          <Breadcrumb><Link href="/">Home</Link></Breadcrumb>
          <Breadcrumb><Link href="/reports">Reports</Link></Breadcrumb>
          <Breadcrumb>Current</Breadcrumb>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items

  - label: Link
    tagName: Link
    category: Navigation
    description: An accessible hyperlink.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Link.html
    snippet: <Link href="#">Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Toolbar
    tagName: Toolbar
    category: Navigation
    description: A container grouping a set of controls.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Toolbar.html
    snippet: |
      <Toolbar aria-label="Text formatting">
          <ToggleButton id="bold">B</ToggleButton>
          <ToggleButton id="italic">I</ToggleButton>
          <Separator orientation="vertical" />
          <Button>Clear</Button>
        </Toolbar>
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

  - label: Disclosure
    tagName: Disclosure
    category: Navigation
    description: A section that expands and collapses its content.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Disclosure.html
    snippet: |
      <Disclosure>
          <Heading>
            <Button slot="trigger">Details ▾</Button>
          </Heading>
          <DisclosurePanel>
            <p>Hidden content revealed on toggle.</p>
          </DisclosurePanel>
        </Disclosure>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultExpanded
        type: boolean
        label: Default Expanded
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: DisclosureGroup
    tagName: DisclosureGroup
    category: Navigation
    description: A group of disclosures, optionally allowing multiple open.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Disclosure.html
    snippet: |
      <DisclosureGroup defaultExpandedKeys={['a']}>
          <Disclosure id="a">
            <Heading><Button slot="trigger">Section A ▾</Button></Heading>
            <DisclosurePanel>Content A</DisclosurePanel>
          </Disclosure>
          <Disclosure id="b">
            <Heading><Button slot="trigger">Section B ▾</Button></Heading>
            <DisclosurePanel>Content B</DisclosurePanel>
          </Disclosure>
        </DisclosureGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: allowsMultipleExpanded
        type: boolean
        label: Allows Multiple Expanded

  # --- Containers & overlays ---
  - label: DialogTrigger
    tagName: DialogTrigger
    category: Containers
    description: A trigger that opens a modal dialog.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Dialog.html
    snippet: |
      <DialogTrigger>
          <Button>Open dialog</Button>
          <ModalOverlay>
            <Modal>
              <Dialog>
                <Heading slot="title">Dialog title</Heading>
                <p>Dialog body content goes here.</p>
                <Button slot="close">Close</Button>
              </Dialog>
            </Modal>
          </ModalOverlay>
        </DialogTrigger>
    props:
      - name: children
        type: expression
        label: Content

  - label: Modal
    tagName: Modal
    category: Containers
    description: A modal surface centered over the page, wrapping a Dialog.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Modal.html
    snippet: |
      <ModalOverlay>
          <Modal>
            <Dialog>
              <Heading slot="title">Modal title</Heading>
              <p>Modal body content.</p>
            </Dialog>
          </Modal>
        </ModalOverlay>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDismissable
        type: boolean
        label: Dismissable

  - label: Popover
    tagName: Popover
    category: Containers
    description: Floating content anchored to a trigger.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Popover.html
    snippet: |
      <DialogTrigger>
          <Button>Open popover</Button>
          <Popover>
            <Dialog>
              <Heading slot="title">Popover title</Heading>
              <p>Popover body content.</p>
            </Dialog>
          </Popover>
        </DialogTrigger>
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
          - { label: Start, value: start }
          - { label: End, value: end }

  - label: Tooltip
    tagName: TooltipTrigger
    category: Containers
    description: A small floating label shown on hover or focus.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Tooltip.html
    snippet: |
      <TooltipTrigger>
          <Button>Hover me</Button>
          <Tooltip>Helpful hint</Tooltip>
        </TooltipTrigger>
    props:
      - name: children
        type: expression
        label: Content
      - name: delay
        type: number
        label: Delay

  # --- Data display ---
  - label: Table
    tagName: Table
    category: Data Display
    description: A sortable, selectable data table.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Table.html
    snippet: |
      <Table aria-label="Files">
          <TableHeader>
            <Column isRowHeader>Name</Column>
            <Column>Type</Column>
            <Column>Size</Column>
          </TableHeader>
          <TableBody>
            <Row>
              <Cell>README.md</Cell>
              <Cell>Markdown</Cell>
              <Cell>4 KB</Cell>
            </Row>
            <Row>
              <Cell>index.ts</Cell>
              <Cell>TypeScript</Cell>
              <Cell>12 KB</Cell>
            </Row>
          </TableBody>
        </Table>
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

  - label: ProgressBar
    tagName: ProgressBar
    category: Data Display
    description: A bar showing progress toward completion.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ProgressBar.html
    snippet: |
      <ProgressBar value={70} aria-label="Loading">
          {({ percentage, valueText }) => (
            <>
              <span>{valueText}</span>
              <div style={{ height: 6, background: '#e5e7eb', borderRadius: 9999 }}>
                <div style={{ width: percentage + '%', height: '100%', background: '#3b82f6', borderRadius: 9999 }} />
              </div>
            </>
          )}
        </ProgressBar>
    props:
      - name: value
        type: number
        label: Value
      - name: minValue
        type: number
        label: Min
      - name: maxValue
        type: number
        label: Max
      - name: isIndeterminate
        type: boolean
        label: Indeterminate

  - label: Meter
    tagName: Meter
    category: Data Display
    description: A graphical display of a scalar value within a known range.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Meter.html
    snippet: |
      <Meter value={60} aria-label="Storage used">
          {({ percentage, valueText }) => (
            <>
              <span>{valueText}</span>
              <div style={{ height: 6, background: '#e5e7eb', borderRadius: 9999 }}>
                <div style={{ width: percentage + '%', height: '100%', background: '#16a34a', borderRadius: 9999 }} />
              </div>
            </>
          )}
        </Meter>
    props:
      - name: value
        type: number
        label: Value
      - name: minValue
        type: number
        label: Min
      - name: maxValue
        type: number
        label: Max

  - label: Separator
    tagName: Separator
    category: Data Display
    description: A visual or semantic divider between content.
    docsUrl: https://react-spectrum.adobe.com/react-aria/Separator.html
    snippet: <Separator />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  # --- Color ---
  - label: ColorPicker
    tagName: ColorPicker
    category: Color
    description: A composable color picker. Wraps color editing components.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ColorPicker.html
    snippet: |
      <ColorPicker defaultValue="#3b82f6">
          <ColorField>
            <Label>Brand color</Label>
            <Input />
          </ColorField>
          <ColorSwatch />
        </ColorPicker>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value

  - label: ColorField
    tagName: ColorField
    category: Color
    description: A text field for entering a color value as a hex string.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ColorField.html
    snippet: |
      <ColorField defaultValue="#7f007f">
          <Label>Color</Label>
          <Input />
        </ColorField>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: ColorSlider
    tagName: ColorSlider
    category: Color
    description: A slider for adjusting a single color channel.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ColorSlider.html
    snippet: |
      <ColorSlider defaultValue="#7f007f" channel="hue">
          <Label />
          <SliderOutput />
          <SliderTrack>
            <ColorThumb />
          </SliderTrack>
        </ColorSlider>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: channel
        type: string
        label: Channel

  - label: ColorWheel
    tagName: ColorWheel
    category: Color
    description: A circular control for picking the hue of a color.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ColorWheel.html
    snippet: |
      <ColorWheel defaultValue="hsl(30, 100%, 50%)" outerRadius={80} innerRadius={60}>
          <ColorWheelTrack />
          <ColorThumb />
        </ColorWheel>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: outerRadius
        type: number
        label: Outer Radius
      - name: innerRadius
        type: number
        label: Inner Radius

  - label: ColorSwatchPicker
    tagName: ColorSwatchPicker
    category: Color
    description: A selectable grid of predefined color swatches.
    docsUrl: https://react-spectrum.adobe.com/react-aria/ColorSwatchPicker.html
    snippet: |
      <ColorSwatchPicker>
          <ColorSwatchPickerItem color="#f87171">
            <ColorSwatch />
          </ColorSwatchPickerItem>
          <ColorSwatchPickerItem color="#34d399">
            <ColorSwatch />
          </ColorSwatchPickerItem>
          <ColorSwatchPickerItem color="#60a5fa">
            <ColorSwatch />
          </ColorSwatchPickerItem>
        </ColorSwatchPicker>
    props:
      - name: children
        type: expression
        label: Content

  # --- Utility ---
  - label: DropZone
    tagName: DropZone
    category: Utility
    description: A target area that accepts dragged and dropped items.
    docsUrl: https://react-spectrum.adobe.com/react-aria/DropZone.html
    snippet: |
      <DropZone>
          <Text slot="label">Drop files here</Text>
        </DropZone>
    props:
      - name: children
        type: expression
        label: Content
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: FileTrigger
    tagName: FileTrigger
    category: Utility
    description: Wraps a button to open the system file picker.
    docsUrl: https://react-spectrum.adobe.com/react-aria/FileTrigger.html
    snippet: |
      <FileTrigger>
          <Button>Select a file</Button>
        </FileTrigger>
    props:
      - name: children
        type: expression
        label: Content
      - name: allowsMultiple
        type: boolean
        label: Allows Multiple
      - name: acceptedFileTypes
        type: expression
        label: Accepted File Types
`;
