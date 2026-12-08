export const HEADLESS_UI_YAML = `name: Headless UI
# Headless UI from the Tailwind Labs team — fully unstyled, fully accessible.
# Pair with Tailwind Play CDN for classes. Components render <div>-level
# primitives you style yourself. Roster verified against the source tree at
# tag @headlessui/react@v2.2.0
# (packages/@headlessui-react/src/index.ts).
source:
  npm: "@headlessui/react"
  version: "2.2.0"

scope:
  - Button
  - Checkbox
  - CloseButton
  - Combobox
  - ComboboxInput
  - ComboboxButton
  - ComboboxOptions
  - ComboboxOption
  - DataInteractive
  - Description
  - Dialog
  - DialogPanel
  - DialogTitle
  - DialogDescription
  - DialogBackdrop
  - Disclosure
  - DisclosureButton
  - DisclosurePanel
  - Field
  - Fieldset
  - Input
  - Label
  - Legend
  - Listbox
  - ListboxButton
  - ListboxOptions
  - ListboxOption
  - ListboxSelectedOption
  - Menu
  - MenuButton
  - MenuItems
  - MenuItem
  - MenuSeparator
  - MenuSection
  - MenuHeading
  - Popover
  - PopoverButton
  - PopoverPanel
  - PopoverGroup
  - PopoverBackdrop
  - Portal
  - Radio
  - RadioGroup
  - Select
  - Switch
  - Tab
  - TabGroup
  - TabList
  - TabPanel
  - TabPanels
  - Textarea
  - Transition
  - TransitionChild

scopeNamespace: Headless

tailwind:
  render:
    enabled: true

components:
  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: An accessible button with data-* state attributes for styling.
    docsUrl: https://headlessui.com/react/button
    snippet: <Button className="rounded bg-blue-600 px-4 py-2 text-white data-[hover]:bg-blue-500 data-[disabled]:opacity-50">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: disabled
        type: boolean
        label: Disabled
      - name: autoFocus
        type: boolean
        label: Auto Focus
      - name: type
        type: string
        label: Type
        options:
          - label: Button
            value: button
          - label: Submit
            value: submit
          - label: Reset
            value: reset
      - name: className
        type: string
        label: Class

  - label: Close Button
    tagName: CloseButton
    category: Buttons
    description: A button that closes the nearest Dialog, Popover, or Menu when clicked.
    docsUrl: https://headlessui.com/react/popover
    snippet: <CloseButton className="rounded bg-gray-100 px-3 py-1.5">Close</CloseButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: disabled
        type: boolean
        label: Disabled
      - name: className
        type: string
        label: Class

  - label: Data Interactive
    tagName: DataInteractive
    category: Buttons
    description: Adds data-hover/data-focus/data-active state attributes to any wrapped element.
    docsUrl: https://headlessui.com/react/button
    snippet: |
      <DataInteractive>
          <a href="#" className="rounded px-3 py-1.5 data-[hover]:bg-gray-100">Link</a>
        </DataInteractive>
    props:
      - name: children
        type: expression
        label: Content

  # --- Forms ---
  - label: Switch
    tagName: Switch
    category: Forms
    description: A toggle between an on and off state.
    docsUrl: https://headlessui.com/react/switch
    snippet: |
      <Switch
          defaultChecked
          className="group inline-flex h-6 w-11 items-center rounded-full bg-gray-200 transition data-[checked]:bg-blue-600"
        >
          <span className="size-4 translate-x-1 rounded-full bg-white transition group-data-[checked]:translate-x-6" />
        </Switch>
    props:
      - name: children
        type: expression
        label: Content
      - name: checked
        type: boolean
        label: Checked
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name
      - name: className
        type: string
        label: Class

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: An accessible checkbox with checked and indeterminate states.
    docsUrl: https://headlessui.com/react/checkbox
    snippet: |
      <Checkbox
          defaultChecked
          className="group block size-5 rounded border bg-white data-[checked]:bg-blue-600"
        >
          <svg className="hidden size-4 fill-white group-data-[checked]:block" viewBox="0 0 14 14">
            <path d="M3 8L6 11L11 3.5" strokeWidth={2} stroke="white" fill="none" />
          </svg>
        </Checkbox>
    props:
      - name: children
        type: expression
        label: Content
      - name: checked
        type: boolean
        label: Checked
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: className
        type: string
        label: Class

  - label: Input
    tagName: Input
    category: Forms
    description: A text input with data-* state attributes, for use inside a Field.
    docsUrl: https://headlessui.com/react/input
    snippet: <Input name="full_name" type="text" className="block w-full rounded border px-3 py-1.5 data-[focus]:outline data-[focus]:outline-2 data-[focus]:outline-blue-500" />
    props:
      - name: name
        type: string
        label: Name
      - name: type
        type: string
        label: Type
        options:
          - label: Text
            value: text
          - label: Email
            value: email
          - label: Password
            value: password
          - label: Number
            value: number
          - label: Search
            value: search
      - name: defaultValue
        type: string
        label: Default Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid
      - name: className
        type: string
        label: Class

  - label: Textarea
    tagName: Textarea
    category: Forms
    description: A multi-line text input with data-* state attributes.
    docsUrl: https://headlessui.com/react/textarea
    snippet: <Textarea name="bio" rows={3} className="block w-full rounded border px-3 py-1.5 data-[focus]:outline data-[focus]:outline-2 data-[focus]:outline-blue-500" />
    props:
      - name: name
        type: string
        label: Name
      - name: rows
        type: number
        label: Rows
      - name: defaultValue
        type: string
        label: Default Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid
      - name: className
        type: string
        label: Class

  - label: Select
    tagName: Select
    category: Forms
    description: A native select element with data-* state attributes, for use inside a Field.
    docsUrl: https://headlessui.com/react/select
    snippet: |
      <Select name="status" className="block w-full rounded border px-3 py-1.5">
          <option value="active">Active</option>
          <option value="paused">Paused</option>
          <option value="delayed">Delayed</option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: name
        type: string
        label: Name
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid
      - name: className
        type: string
        label: Class

  - label: Field
    tagName: Field
    category: Forms
    description: Groups a Label, Description, and control, wiring up their accessibility attributes.
    docsUrl: https://headlessui.com/react/fieldset
    snippet: |
      <Field>
          <Label className="block font-medium">Name</Label>
          <Description className="text-sm text-gray-500">Use your full name.</Description>
          <Input name="full_name" className="mt-1 block w-full rounded border px-3 py-1.5" />
        </Field>
    props:
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled

  - label: Fieldset
    tagName: Fieldset
    category: Forms
    description: Groups a set of Fields under a Legend, disabling them all at once.
    docsUrl: https://headlessui.com/react/fieldset
    snippet: |
      <Fieldset className="space-y-4">
          <Legend className="font-semibold">Shipping details</Legend>
          <Field>
            <Label className="block font-medium">Street</Label>
            <Input name="street" className="mt-1 block w-full rounded border px-3 py-1.5" />
          </Field>
        </Fieldset>
    props:
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled

  - label: Label
    tagName: Label
    category: Forms
    description: An accessible label associated with the control in its parent Field.
    docsUrl: https://headlessui.com/react/fieldset
    snippet: <Label className="block font-medium">Email</Label>
    props:
      - name: children
        type: expression
        label: Text
      - name: passive
        type: boolean
        label: Passive
      - name: className
        type: string
        label: Class

  - label: Description
    tagName: Description
    category: Forms
    description: Accessible helper text associated with the control in its parent Field.
    docsUrl: https://headlessui.com/react/fieldset
    snippet: <Description className="text-sm text-gray-500">We will never share your email.</Description>
    props:
      - name: children
        type: expression
        label: Text
      - name: className
        type: string
        label: Class

  - label: Legend
    tagName: Legend
    category: Forms
    description: A caption for the controls grouped by a Fieldset.
    docsUrl: https://headlessui.com/react/fieldset
    snippet: <Legend className="font-semibold">Billing address</Legend>
    props:
      - name: children
        type: expression
        label: Text
      - name: className
        type: string
        label: Class

  - label: Radio Group
    tagName: RadioGroup
    category: Forms
    description: A set of mutually exclusive radio options.
    docsUrl: https://headlessui.com/react/radio-group
    snippet: |
      <RadioGroup defaultValue="startup" className="space-y-2">
          <Radio value="startup" className="flex cursor-pointer rounded border p-3 data-[checked]:border-blue-500 data-[checked]:bg-blue-50">
            Startup
          </Radio>
          <Radio value="business" className="flex cursor-pointer rounded border p-3 data-[checked]:border-blue-500 data-[checked]:bg-blue-50">
            Business
          </Radio>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: defaultValue
        type: string
        label: Default Value
      - name: name
        type: string
        label: Name
      - name: disabled
        type: boolean
        label: Disabled
      - name: className
        type: string
        label: Class

  # --- Navigation ---
  - label: Menu
    tagName: Menu
    category: Navigation
    description: A dropdown menu with keyboard navigation and focus management.
    docsUrl: https://headlessui.com/react/menu
    snippet: |
      <Menu>
          <MenuButton className="rounded bg-gray-100 px-3 py-1.5">Options</MenuButton>
          <MenuItems anchor="bottom start" className="mt-2 w-40 rounded border bg-white shadow">
            <MenuSection>
              <MenuHeading className="px-3 py-1 text-xs text-gray-400">Account</MenuHeading>
              <MenuItem>
                <a className="block px-3 py-1.5 data-[focus]:bg-gray-100" href="#">Edit</a>
              </MenuItem>
              <MenuItem>
                <a className="block px-3 py-1.5 data-[focus]:bg-gray-100" href="#">Duplicate</a>
              </MenuItem>
            </MenuSection>
            <MenuSeparator className="my-1 h-px bg-gray-200" />
            <MenuItem>
              <a className="block px-3 py-1.5 data-[focus]:bg-gray-100" href="#">Delete</a>
            </MenuItem>
          </MenuItems>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tabs
    tagName: TabGroup
    category: Navigation
    description: Tabbed interface with accessible keyboard navigation between panels.
    docsUrl: https://headlessui.com/react/tabs
    snippet: |
      <TabGroup>
          <TabList className="flex gap-2 border-b">
            <Tab className="px-3 py-1.5 data-[selected]:border-b-2 data-[selected]:border-blue-500">Tab A</Tab>
            <Tab className="px-3 py-1.5 data-[selected]:border-b-2 data-[selected]:border-blue-500">Tab B</Tab>
          </TabList>
          <TabPanels>
            <TabPanel className="p-3">Panel A</TabPanel>
            <TabPanel className="p-3">Panel B</TabPanel>
          </TabPanels>
        </TabGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultIndex
        type: number
        label: Default Index
      - name: vertical
        type: boolean
        label: Vertical
      - name: manual
        type: boolean
        label: Manual Activation

  # --- Containers ---
  - label: Dialog
    tagName: Dialog
    category: Containers
    description: A modal dialog with focus trapping, scroll locking, and a backdrop.
    docsUrl: https://headlessui.com/react/dialog
    snippet: |
      <Dialog open={true} onClose={() => {}} className="relative z-50">
          <DialogBackdrop className="fixed inset-0 bg-black/30" />
          <div className="fixed inset-0 flex items-center justify-center p-4">
            <DialogPanel className="max-w-lg space-y-2 rounded bg-white p-6">
              <DialogTitle className="text-lg font-bold">Confirm action</DialogTitle>
              <DialogDescription className="text-gray-500">This cannot be undone.</DialogDescription>
              <p>Dialog body content.</p>
            </DialogPanel>
          </div>
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: role
        type: string
        label: Role
        options:
          - label: Dialog
            value: dialog
          - label: Alert Dialog
            value: alertdialog

  - label: Disclosure
    tagName: Disclosure
    category: Containers
    description: A button that shows and hides a related panel of content.
    docsUrl: https://headlessui.com/react/disclosure
    snippet: |
      <Disclosure>
          <DisclosureButton className="rounded bg-gray-100 px-3 py-1.5">
            Is this accessible?
          </DisclosureButton>
          <DisclosurePanel className="p-3 text-gray-600">
            Yes, it uses ARIA attributes and keyboard interactions.
          </DisclosurePanel>
        </Disclosure>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultOpen
        type: boolean
        label: Default Open

  - label: Popover
    tagName: Popover
    category: Containers
    description: A floating panel anchored to a trigger, dismissed on outside click.
    docsUrl: https://headlessui.com/react/popover
    snippet: |
      <Popover className="relative">
          <PopoverButton className="rounded bg-gray-100 px-3 py-1.5">Solutions</PopoverButton>
          <PopoverPanel anchor="bottom" className="mt-2 w-56 rounded border bg-white p-3 shadow">
            <div className="flex flex-col gap-2">
              <a href="#" className="data-[focus]:bg-gray-100">Analytics</a>
              <a href="#" className="data-[focus]:bg-gray-100">Engagement</a>
            </div>
          </PopoverPanel>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content

  - label: Popover Group
    tagName: PopoverGroup
    category: Containers
    description: Groups related Popovers so only one is open at a time and Tab moves between them.
    docsUrl: https://headlessui.com/react/popover
    snippet: |
      <PopoverGroup className="flex gap-4">
          <Popover className="relative">
            <PopoverButton className="rounded bg-gray-100 px-3 py-1.5">Product</PopoverButton>
            <PopoverPanel anchor="bottom" className="mt-2 rounded border bg-white p-3 shadow">Product menu</PopoverPanel>
          </Popover>
          <Popover className="relative">
            <PopoverButton className="rounded bg-gray-100 px-3 py-1.5">Company</PopoverButton>
            <PopoverPanel anchor="bottom" className="mt-2 rounded border bg-white p-3 shadow">Company menu</PopoverPanel>
          </Popover>
        </PopoverGroup>
    props:
      - name: children
        type: expression
        label: Content

  - label: Portal
    tagName: Portal
    category: Containers
    description: Renders its children into a node appended to the document body.
    docsUrl: https://headlessui.com/react/portal
    snippet: |
      <Portal>
          <div className="rounded bg-white p-3 shadow">Rendered in a portal</div>
        </Portal>
    props:
      - name: children
        type: expression
        label: Content

  # --- Selects ---
  - label: Listbox
    tagName: Listbox
    category: Selects
    description: A custom, fully stylable select control with keyboard navigation.
    docsUrl: https://headlessui.com/react/listbox
    snippet: |
      <Listbox defaultValue="active">
          <ListboxButton className="rounded border px-3 py-1.5">Select status</ListboxButton>
          <ListboxOptions anchor="bottom" className="mt-2 w-40 rounded border bg-white shadow">
            <ListboxOption value="active" className="px-3 py-1.5 data-[focus]:bg-gray-100">Active</ListboxOption>
            <ListboxOption value="paused" className="px-3 py-1.5 data-[focus]:bg-gray-100">Paused</ListboxOption>
          </ListboxOptions>
        </Listbox>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value
      - name: defaultValue
        type: string
        label: Default Value
      - name: name
        type: string
        label: Name
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Combobox
    tagName: Combobox
    category: Selects
    description: A select with a text input for filtering and typeahead.
    docsUrl: https://headlessui.com/react/combobox
    snippet: |
      <Combobox>
          <ComboboxInput className="rounded border px-3 py-1.5" placeholder="Search..." />
          <ComboboxButton className="px-2">▾</ComboboxButton>
          <ComboboxOptions anchor="bottom" className="mt-2 w-48 rounded border bg-white shadow">
            <ComboboxOption value="durward" className="px-3 py-1.5 data-[focus]:bg-gray-100">Durward Reynolds</ComboboxOption>
            <ComboboxOption value="kenton" className="px-3 py-1.5 data-[focus]:bg-gray-100">Kenton Towne</ComboboxOption>
          </ComboboxOptions>
        </Combobox>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value
      - name: defaultValue
        type: string
        label: Default Value
      - name: name
        type: string
        label: Name
      - name: multiple
        type: boolean
        label: Multiple
      - name: immediate
        type: boolean
        label: Open On Focus
      - name: disabled
        type: boolean
        label: Disabled

  # --- Utilities ---
  - label: Transition
    tagName: Transition
    category: Utilities
    description: Animates the mounting and unmounting of an element via enter/leave classes.
    docsUrl: https://headlessui.com/react/transition
    snippet: |
      <Transition
          show={true}
          enter="transition duration-200"
          enterFrom="opacity-0 scale-95"
          enterTo="opacity-100 scale-100"
          leave="transition duration-150"
          leaveFrom="opacity-100 scale-100"
          leaveTo="opacity-0 scale-95"
        >
          <div className="rounded bg-white p-4 shadow">I fade and scale in.</div>
        </Transition>
    props:
      - name: children
        type: expression
        label: Content
      - name: show
        type: boolean
        label: Show
      - name: appear
        type: boolean
        label: Appear
      - name: enter
        type: string
        label: Enter
      - name: enterFrom
        type: string
        label: Enter From
      - name: enterTo
        type: string
        label: Enter To
      - name: leave
        type: string
        label: Leave
      - name: leaveFrom
        type: string
        label: Leave From
      - name: leaveTo
        type: string
        label: Leave To
`;
