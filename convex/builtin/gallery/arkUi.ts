export const ARK_UI_YAML = `name: Ark UI
# Ark UI — fully unstyled, accessible React primitives built on Zag.js state
# machines. Ark ships no styles out of the box, so we supply a minimal
# globalCss so components look recognisable. Real projects would replace this
# with Tailwind or their own CSS system. Roster verified against the
# @ark-ui/react@5.4.0 source tree (packages/react/src/components).
source:
  npm: "@ark-ui/react"
  version: "5.4.0"

scope:
  - Accordion
  - Avatar
  - Carousel
  - Checkbox
  - Clipboard
  - Collapsible
  - ColorPicker
  - Combobox
  - DatePicker
  - Dialog
  - Editable
  - Field
  - Fieldset
  - FileUpload
  - FocusTrap
  - Format
  - Highlight
  - HoverCard
  - Menu
  - NumberInput
  - Pagination
  - PinInput
  - Popover
  - Portal
  - Presence
  - Progress
  - QrCode
  - RadioGroup
  - RatingGroup
  - SegmentGroup
  - Select
  - SignaturePad
  - Slider
  - Splitter
  - Steps
  - Switch
  - Tabs
  - TagsInput
  - TimePicker
  - Timer
  - Toast
  - Toaster
  - Toggle
  - ToggleGroup
  - Tooltip
  - Tour
  - TreeView
  - createToaster
  - createListCollection
  - createTreeCollection

scopeNamespace: Ark

globalCss: |
  button { cursor: pointer; font: inherit; }
  [data-scope=dialog][data-part=backdrop],
  [data-scope=popover][data-part=backdrop] {
    position: fixed; inset: 0; background: rgba(0,0,0,0.4);
  }
  [data-scope=dialog][data-part=positioner] {
    position: fixed; inset: 0; display: flex; align-items: center; justify-content: center;
  }
  [data-scope=dialog][data-part=content],
  [data-scope=popover][data-part=content],
  [data-scope=menu][data-part=content],
  [data-scope=combobox][data-part=content],
  [data-scope=select][data-part=content],
  [data-scope=hover-card][data-part=content],
  [data-scope=tooltip][data-part=content] {
    background: white; padding: 1rem; border-radius: 0.5rem;
    box-shadow: 0 10px 25px rgba(0,0,0,0.2); min-width: 220px;
  }
  [data-scope=tabs][data-part=list],
  [data-scope=segment-group][data-part=root] {
    display: flex; gap: 0.25rem; border-bottom: 1px solid #e5e7eb;
  }
  [data-scope=tabs][data-part=trigger] {
    padding: 0.5rem 1rem; background: transparent; border: none; border-bottom: 2px solid transparent;
  }
  [data-scope=tabs][data-part=trigger][data-selected] {
    border-bottom-color: #3b82f6; color: #3b82f6;
  }
  [data-scope=switch][data-part=control] {
    width: 40px; height: 24px; background: #e5e7eb; border-radius: 9999px; position: relative;
  }
  [data-scope=switch][data-part=thumb] {
    width: 20px; height: 20px; background: white; border-radius: 50%;
    position: absolute; top: 2px; left: 2px; transition: 0.15s;
  }
  [data-scope=switch][data-part=control][data-state=checked] { background: #3b82f6; }
  [data-scope=switch][data-part=control][data-state=checked] [data-part=thumb] {
    transform: translateX(16px);
  }
  [data-scope=slider][data-part=track] {
    height: 6px; background: #e5e7eb; border-radius: 9999px; position: relative;
  }
  [data-scope=slider][data-part=range] {
    height: 100%; background: #3b82f6; border-radius: 9999px;
  }
  [data-scope=slider][data-part=thumb] {
    width: 16px; height: 16px; background: white; border: 2px solid #3b82f6; border-radius: 50%;
  }
  [data-scope=progress][data-part=track] {
    height: 8px; background: #e5e7eb; border-radius: 9999px; overflow: hidden;
  }
  [data-scope=progress][data-part=range] { height: 100%; background: #3b82f6; }
  /* ---- baseline for the remaining components (low specificity; scope rules above win) ---- */
  [data-part=label], [data-part=item-text], [data-part=value-text] { font-size: 0.875rem; font-weight: 500; color: #374151; }
  [data-part=input], [data-part=channel-input] {
    padding: 0.45rem 0.7rem; border: 1px solid #d1d5db; border-radius: 0.375rem; font: inherit; background: white;
  }
  [data-part=input]:focus, [data-part=channel-input]:focus { outline: 2px solid #3b82f6; outline-offset: 0; }
  [data-part=trigger], [data-part=next-trigger], [data-part=prev-trigger], [data-part=clear-trigger], [data-part=decrement-trigger], [data-part=increment-trigger] {
    padding: 0.4rem 0.7rem; border: 1px solid #d1d5db; border-radius: 0.375rem; background: white; cursor: pointer; font: inherit; line-height: 1;
  }
  [data-part=item] { padding: 0.35rem 0.5rem; border-radius: 0.25rem; cursor: pointer; }
  [data-part=item][data-highlighted], [data-part=item]:hover { background: #f3f4f6; }
  /* ---- checkbox + radio ---- */
  [data-scope=checkbox][data-part=root], [data-scope=radio-group][data-part=item] { display: inline-flex; align-items: center; gap: 0.5rem; cursor: pointer; }
  [data-scope=radio-group][data-part=root] { display: flex; flex-direction: column; gap: 0.5rem; }
  [data-scope=checkbox][data-part=control], [data-scope=radio-group][data-part=item-control] {
    width: 20px; height: 20px; border: 2px solid #9ca3af; border-radius: 0.3rem;
    display: inline-flex; align-items: center; justify-content: center; background: white; color: white; flex: none;
  }
  [data-scope=radio-group][data-part=item-control] { border-radius: 50%; }
  [data-scope=checkbox][data-part=control][data-state=checked], [data-scope=radio-group][data-part=item-control][data-state=checked] { background: #3b82f6; border-color: #3b82f6; }
  /* ---- number / pin / tags inputs ---- */
  [data-scope=number-input][data-part=control] { display: inline-flex; align-items: stretch; }
  [data-scope=number-input][data-part=input] { border-radius: 0.375rem 0 0 0.375rem; }
  [data-scope=number-input][data-part=increment-trigger] { border-radius: 0 0.375rem 0 0; border-left: 0; }
  [data-scope=number-input][data-part=decrement-trigger] { border-radius: 0 0 0.375rem 0; border-left: 0; border-top: 0; }
  [data-scope=pin-input][data-part=input] { width: 2.5rem; text-align: center; margin-right: 0.35rem; }
  [data-scope=tags-input][data-part=control] { display: flex; flex-wrap: wrap; gap: 0.35rem; padding: 0.35rem; border: 1px solid #d1d5db; border-radius: 0.375rem; }
  [data-scope=tags-input][data-part=item] { display: inline-flex; align-items: center; gap: 0.25rem; padding: 0.15rem 0.5rem; background: #eff6ff; color: #1d4ed8; border-radius: 9999px; font-size: 0.8rem; }
  /* ---- accordion / collapsible ---- */
  [data-scope=accordion][data-part=item], [data-scope=collapsible][data-part=root] { border-bottom: 1px solid #e5e7eb; }
  [data-scope=accordion][data-part=item-trigger], [data-scope=collapsible][data-part=trigger] {
    width: 100%; display: flex; justify-content: space-between; align-items: center; padding: 0.75rem 0.25rem; background: none; border: none; cursor: pointer; font-weight: 500; text-align: left;
  }
  [data-scope=accordion][data-part=item-content], [data-scope=collapsible][data-part=content] { padding: 0 0.25rem 0.75rem; color: #4b5563; }
  /* ---- avatar ---- */
  [data-scope=avatar][data-part=root] { width: 44px; height: 44px; border-radius: 50%; overflow: hidden; display: inline-flex; align-items: center; justify-content: center; background: #e5e7eb; color: #374151; font-weight: 600; }
  [data-scope=avatar][data-part=image] { width: 100%; height: 100%; object-fit: cover; }
  /* ---- rating ---- */
  [data-scope=rating-group][data-part=control] { display: inline-flex; gap: 0.15rem; }
  [data-scope=rating-group][data-part=item] { color: #d1d5db; font-size: 1.25rem; padding: 0; }
  [data-scope=rating-group][data-part=item][data-highlighted] { color: #f59e0b; background: none; }
  /* ---- field / fieldset / editable ---- */
  [data-scope=field][data-part=root], [data-scope=fieldset][data-part=root] { display: flex; flex-direction: column; gap: 0.35rem; }
  [data-scope=field][data-part=helper-text], [data-scope=fieldset][data-part=helper-text] { font-size: 0.8rem; color: #6b7280; }
  [data-scope=field][data-part=error-text] { font-size: 0.8rem; color: #dc2626; }
  [data-scope=editable][data-part=preview] { padding: 0.4rem 0.6rem; border-radius: 0.375rem; cursor: text; }
  [data-scope=editable][data-part=preview]:hover { background: #f3f4f6; }
  /* ---- pagination / steps / toggle ---- */
  [data-scope=pagination][data-part=root] { display: inline-flex; gap: 0.25rem; }
  [data-scope=pagination][data-part=item][data-selected] { background: #3b82f6; color: white; border-color: #3b82f6; }
  [data-scope=steps][data-part=list] { display: flex; gap: 1rem; }
  [data-scope=steps][data-part=item] { display: flex; align-items: center; gap: 0.5rem; }
  [data-scope=steps][data-part=indicator] { width: 26px; height: 26px; border-radius: 50%; background: #e5e7eb; color: #374151; display: inline-flex; align-items: center; justify-content: center; font-size: 0.8rem; }
  [data-scope=steps][data-part=item][data-current] [data-part=indicator], [data-scope=steps][data-part=item][data-complete] [data-part=indicator] { background: #3b82f6; color: white; }
  [data-scope=toggle][data-part=root], [data-scope=toggle-group][data-part=item] { padding: 0.4rem 0.7rem; border: 1px solid #d1d5db; border-radius: 0.375rem; background: white; cursor: pointer; }
  [data-scope=toggle][data-part=root][data-state=on], [data-scope=toggle-group][data-part=item][data-state=on] { background: #eff6ff; border-color: #3b82f6; color: #1d4ed8; }
  /* ---- clipboard / color-picker swatch ---- */
  [data-scope=clipboard][data-part=control] { display: inline-flex; gap: 0.35rem; }
  [data-scope=color-picker][data-part=value-swatch], [data-scope=color-picker][data-part=trigger] { width: 28px; height: 28px; border-radius: 0.375rem; border: 1px solid #d1d5db; }

components:
  # --- Forms ---
  - label: Switch
    tagName: Switch.Root
    category: Forms
    description: Toggle between an on and off state.
    docsUrl: https://ark-ui.com/docs/components/switch
    snippet: |
      <Switch.Root>
          <Switch.Control>
            <Switch.Thumb />
          </Switch.Control>
          <Switch.Label>Enable</Switch.Label>
          <Switch.HiddenInput />
        </Switch.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid

  - label: Checkbox
    tagName: Checkbox.Root
    category: Forms
    description: A control that allows the user to toggle a value.
    docsUrl: https://ark-ui.com/docs/components/checkbox
    snippet: |
      <Checkbox.Root>
          <Checkbox.Control>
            <Checkbox.Indicator>✓</Checkbox.Indicator>
          </Checkbox.Control>
          <Checkbox.Label>Accept terms</Checkbox.Label>
          <Checkbox.HiddenInput />
        </Checkbox.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid

  - label: Slider
    tagName: Slider.Root
    category: Forms
    description: Lets the user select a value within a range.
    docsUrl: https://ark-ui.com/docs/components/slider
    snippet: |
      <Slider.Root defaultValue={[40]}>
          <Slider.Label>Volume</Slider.Label>
          <Slider.Control>
            <Slider.Track>
              <Slider.Range />
            </Slider.Track>
            <Slider.Thumb index={0}>
              <Slider.HiddenInput />
            </Slider.Thumb>
          </Slider.Control>
        </Slider.Root>
    props:
      - name: children
        type: expression
        label: Content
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

  - label: RadioGroup
    tagName: RadioGroup.Root
    category: Forms
    description: A set of mutually exclusive radio options.
    docsUrl: https://ark-ui.com/docs/components/radio-group
    snippet: |
      <RadioGroup.Root defaultValue="a">
          <RadioGroup.Label>Plan</RadioGroup.Label>
          <RadioGroup.Item value="a">
            <RadioGroup.ItemControl />
            <RadioGroup.ItemText>Basic</RadioGroup.ItemText>
            <RadioGroup.ItemHiddenInput />
          </RadioGroup.Item>
          <RadioGroup.Item value="b">
            <RadioGroup.ItemControl />
            <RadioGroup.ItemText>Pro</RadioGroup.ItemText>
            <RadioGroup.ItemHiddenInput />
          </RadioGroup.Item>
        </RadioGroup.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: NumberInput
    tagName: NumberInput.Root
    category: Forms
    description: A numeric input with increment and decrement controls.
    docsUrl: https://ark-ui.com/docs/components/number-input
    snippet: |
      <NumberInput.Root defaultValue="5">
          <NumberInput.Label>Quantity</NumberInput.Label>
          <NumberInput.Control>
            <NumberInput.Input />
            <NumberInput.IncrementTrigger>+</NumberInput.IncrementTrigger>
            <NumberInput.DecrementTrigger>−</NumberInput.DecrementTrigger>
          </NumberInput.Control>
        </NumberInput.Root>
    props:
      - name: defaultValue
        type: string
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

  - label: PinInput
    tagName: PinInput.Root
    category: Forms
    description: A sequence of single-character inputs for codes and OTPs.
    docsUrl: https://ark-ui.com/docs/components/pin-input
    snippet: |
      <PinInput.Root>
          <PinInput.Label>PIN</PinInput.Label>
          <PinInput.Control>
            <PinInput.Input index={0} />
            <PinInput.Input index={1} />
            <PinInput.Input index={2} />
            <PinInput.Input index={3} />
          </PinInput.Control>
          <PinInput.HiddenInput />
        </PinInput.Root>
    props:
      - name: defaultValue
        type: expression
        label: Default Value
      - name: otp
        type: boolean
        label: OTP Mode
      - name: mask
        type: boolean
        label: Mask
      - name: placeholder
        type: string
        label: Placeholder
      - name: disabled
        type: boolean
        label: Disabled

  - label: Editable
    tagName: Editable.Root
    category: Forms
    description: Inline text that switches between preview and edit modes.
    docsUrl: https://ark-ui.com/docs/components/editable
    snippet: |
      <Editable.Root defaultValue="Click to edit" placeholder="Enter text">
          <Editable.Label>Name</Editable.Label>
          <Editable.Area>
            <Editable.Input />
            <Editable.Preview />
          </Editable.Area>
        </Editable.Root>
    props:
      - name: defaultValue
        type: string
        label: Default Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: activationMode
        type: string
        label: Activation Mode
        options:
          - { label: Focus, value: focus }
          - { label: Double click, value: dblclick }
          - { label: Click, value: click }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Field
    tagName: Field.Root
    category: Forms
    description: Composable label, input, helper and error text for form fields.
    docsUrl: https://ark-ui.com/docs/components/field
    snippet: |
      <Field.Root>
          <Field.Label>Email</Field.Label>
          <Field.Input placeholder="you@example.com" />
          <Field.HelperText>We never share your email.</Field.HelperText>
          <Field.ErrorText>This field is required.</Field.ErrorText>
        </Field.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: invalid
        type: boolean
        label: Invalid
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled
      - name: readOnly
        type: boolean
        label: Read Only

  - label: Fieldset
    tagName: Fieldset.Root
    category: Forms
    description: Groups related form controls with a legend.
    docsUrl: https://ark-ui.com/docs/components/fieldset
    snippet: |
      <Fieldset.Root>
          <Fieldset.Legend>Shipping address</Fieldset.Legend>
          <Fieldset.HelperText>Where should we deliver?</Fieldset.HelperText>
        </Fieldset.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled
      - name: invalid
        type: boolean
        label: Invalid

  - label: SegmentGroup
    tagName: SegmentGroup.Root
    category: Forms
    description: A segmented control for choosing one option from a small set.
    docsUrl: https://ark-ui.com/docs/components/segment-group
    snippet: |
      <SegmentGroup.Root defaultValue="day">
          <SegmentGroup.Indicator />
          <SegmentGroup.Item value="day">
            <SegmentGroup.ItemText>Day</SegmentGroup.ItemText>
            <SegmentGroup.ItemControl />
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
          <SegmentGroup.Item value="week">
            <SegmentGroup.ItemText>Week</SegmentGroup.ItemText>
            <SegmentGroup.ItemControl />
            <SegmentGroup.ItemHiddenInput />
          </SegmentGroup.Item>
        </SegmentGroup.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: disabled
        type: boolean
        label: Disabled

  - label: RatingGroup
    tagName: RatingGroup.Root
    category: Forms
    description: A star-style rating control.
    docsUrl: https://ark-ui.com/docs/components/rating-group
    snippet: |
      <RatingGroup.Root count={5} defaultValue={3}>
          <RatingGroup.Label>Rate us</RatingGroup.Label>
          <RatingGroup.Control>
            <RatingGroup.Context>
              {(api) =>
                api.items.map((index) => (
                  <RatingGroup.Item key={index} index={index}>
                    <RatingGroup.ItemContext>
                      {(item) => (item.highlighted ? '★' : '☆')}
                    </RatingGroup.ItemContext>
                  </RatingGroup.Item>
                ))
              }
            </RatingGroup.Context>
          </RatingGroup.Control>
          <RatingGroup.HiddenInput />
        </RatingGroup.Root>
    props:
      - name: count
        type: number
        label: Count
      - name: defaultValue
        type: number
        label: Default Value
      - name: allowHalf
        type: boolean
        label: Allow Half
      - name: readOnly
        type: boolean
        label: Read Only

  - label: ColorPicker
    tagName: ColorPicker.Root
    category: Forms
    description: A control for picking a color value.
    docsUrl: https://ark-ui.com/docs/components/color-picker
    snippet: |
      <ColorPicker.Root defaultValue="#3b82f6">
          <ColorPicker.Label>Brand color</ColorPicker.Label>
          <ColorPicker.Control>
            <ColorPicker.ChannelInput channel="hex" />
            <ColorPicker.Trigger>
              <ColorPicker.ValueSwatch />
            </ColorPicker.Trigger>
          </ColorPicker.Control>
          <ColorPicker.HiddenInput />
        </ColorPicker.Root>
    props:
      - name: defaultValue
        type: string
        label: Default Value
      - name: format
        type: string
        label: Format
        options:
          - { label: RGBA, value: rgba }
          - { label: HSLA, value: hsla }
          - { label: HSBA, value: hsba }
      - name: disabled
        type: boolean
        label: Disabled

  - label: TagsInput
    tagName: TagsInput.Root
    category: Forms
    description: An input that collects multiple values as removable tags.
    docsUrl: https://ark-ui.com/docs/components/tags-input
    snippet: |
      <TagsInput.Root defaultValue={['React', 'Vue']}>
          <TagsInput.Label>Frameworks</TagsInput.Label>
          <TagsInput.Control>
            <TagsInput.Context>
              {(api) =>
                api.value.map((value, index) => (
                  <TagsInput.Item key={index} index={index} value={value}>
                    <TagsInput.ItemPreview>
                      <TagsInput.ItemText>{value}</TagsInput.ItemText>
                      <TagsInput.ItemDeleteTrigger>×</TagsInput.ItemDeleteTrigger>
                    </TagsInput.ItemPreview>
                    <TagsInput.ItemInput />
                  </TagsInput.Item>
                ))
              }
            </TagsInput.Context>
            <TagsInput.Input placeholder="Add tag" />
          </TagsInput.Control>
          <TagsInput.HiddenInput />
        </TagsInput.Root>
    props:
      - name: defaultValue
        type: expression
        label: Default Value
      - name: max
        type: number
        label: Max
      - name: addOnPaste
        type: boolean
        label: Add On Paste
      - name: disabled
        type: boolean
        label: Disabled

  - label: SignaturePad
    tagName: SignaturePad.Root
    category: Forms
    description: A canvas for capturing freehand signatures.
    docsUrl: https://ark-ui.com/docs/components/signature-pad
    snippet: |
      <SignaturePad.Root>
          <SignaturePad.Label>Sign here</SignaturePad.Label>
          <SignaturePad.Control>
            <SignaturePad.Segment />
            <SignaturePad.ClearTrigger>Clear</SignaturePad.ClearTrigger>
            <SignaturePad.Guide />
          </SignaturePad.Control>
          <SignaturePad.HiddenInput />
        </SignaturePad.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled
      - name: readOnly
        type: boolean
        label: Read Only

  - label: FileUpload
    tagName: FileUpload.Root
    category: Forms
    description: A dropzone and trigger for selecting files.
    docsUrl: https://ark-ui.com/docs/components/file-upload
    snippet: |
      <FileUpload.Root maxFiles={3}>
          <FileUpload.Label>Upload files</FileUpload.Label>
          <FileUpload.Dropzone>Drag & drop files here</FileUpload.Dropzone>
          <FileUpload.Trigger>Choose files</FileUpload.Trigger>
          <FileUpload.ItemGroup>
            <FileUpload.Context>
              {(api) =>
                api.acceptedFiles.map((file) => (
                  <FileUpload.Item key={file.name} file={file}>
                    <FileUpload.ItemName />
                    <FileUpload.ItemSizeText />
                    <FileUpload.ItemDeleteTrigger>×</FileUpload.ItemDeleteTrigger>
                  </FileUpload.Item>
                ))
              }
            </FileUpload.Context>
          </FileUpload.ItemGroup>
          <FileUpload.HiddenInput />
        </FileUpload.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: maxFiles
        type: number
        label: Max Files
      - name: accept
        type: string
        label: Accept
      - name: disabled
        type: boolean
        label: Disabled

  # --- Selection & pickers ---
  - label: Combobox
    tagName: Combobox.Root
    category: Selection
    description: A text input with an autocomplete listbox.
    docsUrl: https://ark-ui.com/docs/components/combobox
    snippet: |
      <Combobox.Root collection={createListCollection({ items: [{ label: 'Apple', value: 'apple' }, { label: 'Banana', value: 'banana' }, { label: 'Cherry', value: 'cherry' }] })}>
          <Combobox.Label>Fruit</Combobox.Label>
          <Combobox.Control>
            <Combobox.Input />
            <Combobox.Trigger>▼</Combobox.Trigger>
          </Combobox.Control>
          <Combobox.Positioner>
            <Combobox.Content>
              <Combobox.Item item={{ label: 'Apple', value: 'apple' }}>
                <Combobox.ItemText>Apple</Combobox.ItemText>
                <Combobox.ItemIndicator>✓</Combobox.ItemIndicator>
              </Combobox.Item>
            </Combobox.Content>
          </Combobox.Positioner>
        </Combobox.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: collection
        type: expression
        label: Collection
      - name: placeholder
        type: string
        label: Placeholder
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select.Root
    category: Selection
    description: A control for selecting from a list of options.
    docsUrl: https://ark-ui.com/docs/components/select
    snippet: |
      <Select.Root collection={createListCollection({ items: [{ label: 'React', value: 'react' }, { label: 'Vue', value: 'vue' }, { label: 'Svelte', value: 'svelte' }] })}>
          <Select.Label>Framework</Select.Label>
          <Select.Control>
            <Select.Trigger>
              <Select.ValueText placeholder="Pick one" />
              <Select.Indicator>▼</Select.Indicator>
            </Select.Trigger>
          </Select.Control>
          <Select.Positioner>
            <Select.Content>
              <Select.Item item={{ label: 'React', value: 'react' }}>
                <Select.ItemText>React</Select.ItemText>
                <Select.ItemIndicator>✓</Select.ItemIndicator>
              </Select.Item>
            </Select.Content>
          </Select.Positioner>
          <Select.HiddenSelect />
        </Select.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: collection
        type: expression
        label: Collection
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled
      - name: positioning
        type: expression
        label: Positioning

  - label: DatePicker
    tagName: DatePicker.Root
    category: Selection
    description: A calendar control for selecting dates.
    docsUrl: https://ark-ui.com/docs/components/date-picker
    snippet: |
      <DatePicker.Root>
          <DatePicker.Label>Date</DatePicker.Label>
          <DatePicker.Control>
            <DatePicker.Input />
            <DatePicker.Trigger>📅</DatePicker.Trigger>
          </DatePicker.Control>
          <DatePicker.Positioner>
            <DatePicker.Content>
              <DatePicker.View view="day">
                <DatePicker.Context>
                  {(api) => (
                    <DatePicker.Table>
                      <DatePicker.TableBody />
                    </DatePicker.Table>
                  )}
                </DatePicker.Context>
              </DatePicker.View>
            </DatePicker.Content>
          </DatePicker.Positioner>
        </DatePicker.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Range, value: range }
          - { label: Multiple, value: multiple }
      - name: min
        type: string
        label: Min
      - name: max
        type: string
        label: Max

  - label: TimePicker
    tagName: TimePicker.Root
    category: Selection
    description: A control for selecting a time of day.
    docsUrl: https://ark-ui.com/docs/components/time-picker
    snippet: |
      <TimePicker.Root>
          <TimePicker.Label>Time</TimePicker.Label>
          <TimePicker.Control>
            <TimePicker.Input />
            <TimePicker.Trigger>🕑</TimePicker.Trigger>
          </TimePicker.Control>
          <TimePicker.Positioner>
            <TimePicker.Content>
              <TimePicker.Column unit="hour">
                <TimePicker.Cell value={9}>09</TimePicker.Cell>
              </TimePicker.Column>
            </TimePicker.Content>
          </TimePicker.Positioner>
        </TimePicker.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: min
        type: string
        label: Min
      - name: max
        type: string
        label: Max
      - name: disabled
        type: boolean
        label: Disabled

  # --- Navigation ---
  - label: Tabs
    tagName: Tabs.Root
    category: Navigation
    description: Layered sections of content shown one panel at a time.
    docsUrl: https://ark-ui.com/docs/components/tabs
    snippet: |
      <Tabs.Root defaultValue="a">
          <Tabs.List>
            <Tabs.Trigger value="a">Account</Tabs.Trigger>
            <Tabs.Trigger value="b">Password</Tabs.Trigger>
            <Tabs.Indicator />
          </Tabs.List>
          <Tabs.Content value="a">Account settings</Tabs.Content>
          <Tabs.Content value="b">Password settings</Tabs.Content>
        </Tabs.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default Value
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: activationMode
        type: string
        label: Activation Mode
        options:
          - { label: Automatic, value: automatic }
          - { label: Manual, value: manual }

  - label: Menu
    tagName: Menu.Root
    category: Navigation
    description: A dropdown menu of actions or links.
    docsUrl: https://ark-ui.com/docs/components/menu
    snippet: |
      <Menu.Root>
          <Menu.Trigger>Open menu</Menu.Trigger>
          <Menu.Positioner>
            <Menu.Content>
              <Menu.Item value="edit">Edit</Menu.Item>
              <Menu.Item value="duplicate">Duplicate</Menu.Item>
              <Menu.Separator />
              <Menu.Item value="delete">Delete</Menu.Item>
            </Menu.Content>
          </Menu.Positioner>
        </Menu.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: closeOnSelect
        type: boolean
        label: Close On Select
      - name: positioning
        type: expression
        label: Positioning

  - label: Pagination
    tagName: Pagination.Root
    category: Navigation
    description: Navigation controls for paginated content.
    docsUrl: https://ark-ui.com/docs/components/pagination
    snippet: |
      <Pagination.Root count={50} pageSize={10} defaultPage={1}>
          <Pagination.PrevTrigger>‹</Pagination.PrevTrigger>
          <Pagination.Context>
            {(api) =>
              api.pages.map((page, i) =>
                page.type === 'page' ? (
                  <Pagination.Item key={i} {...page}>{page.value}</Pagination.Item>
                ) : (
                  <Pagination.Ellipsis key={i} index={i}>…</Pagination.Ellipsis>
                ),
              )
            }
          </Pagination.Context>
          <Pagination.NextTrigger>›</Pagination.NextTrigger>
        </Pagination.Root>
    props:
      - name: count
        type: number
        label: Count
      - name: pageSize
        type: number
        label: Page Size
      - name: defaultPage
        type: number
        label: Default Page
      - name: siblingCount
        type: number
        label: Sibling Count

  - label: TreeView
    tagName: TreeView.Root
    category: Navigation
    description: A hierarchical tree of expandable nodes.
    docsUrl: https://ark-ui.com/docs/components/tree-view
    snippet: |
      <TreeView.Root collection={createTreeCollection({ rootNode: { value: 'ROOT', children: [{ value: 'src', children: [{ value: 'index.ts' }] }, { value: 'README.md' }] } })}>
          <TreeView.Label>Files</TreeView.Label>
          <TreeView.Tree>
            <TreeView.Branch value="src">
              <TreeView.BranchControl>
                <TreeView.BranchText>src</TreeView.BranchText>
              </TreeView.BranchControl>
              <TreeView.BranchContent>
                <TreeView.Item value="index.ts">
                  <TreeView.ItemText>index.ts</TreeView.ItemText>
                </TreeView.Item>
              </TreeView.BranchContent>
            </TreeView.Branch>
          </TreeView.Tree>
        </TreeView.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: collection
        type: expression
        label: Collection
      - name: selectionMode
        type: string
        label: Selection Mode
        options:
          - { label: Single, value: single }
          - { label: Multiple, value: multiple }

  - label: Steps
    tagName: Steps.Root
    category: Navigation
    description: A multi-step progress indicator / wizard.
    docsUrl: https://ark-ui.com/docs/components/steps
    snippet: |
      <Steps.Root count={3} defaultStep={0}>
          <Steps.List>
            <Steps.Item index={0}>
              <Steps.Trigger>
                <Steps.Indicator>1</Steps.Indicator>
              </Steps.Trigger>
              <Steps.Separator />
            </Steps.Item>
            <Steps.Item index={1}>
              <Steps.Trigger>
                <Steps.Indicator>2</Steps.Indicator>
              </Steps.Trigger>
              <Steps.Separator />
            </Steps.Item>
          </Steps.List>
          <Steps.Content index={0}>Step one</Steps.Content>
          <Steps.Content index={1}>Step two</Steps.Content>
        </Steps.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: count
        type: number
        label: Count
      - name: defaultStep
        type: number
        label: Default Step
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Carousel
    tagName: Carousel.Root
    category: Navigation
    description: A slideshow for cycling through content.
    docsUrl: https://ark-ui.com/docs/components/carousel
    snippet: |
      <Carousel.Root slideCount={3}>
          <Carousel.Control>
            <Carousel.PrevTrigger>‹</Carousel.PrevTrigger>
            <Carousel.NextTrigger>›</Carousel.NextTrigger>
          </Carousel.Control>
          <Carousel.IndicatorGroup>
            <Carousel.Indicator index={0} />
            <Carousel.Indicator index={1} />
            <Carousel.Indicator index={2} />
          </Carousel.IndicatorGroup>
          <Carousel.ItemGroup>
            <Carousel.Item index={0}>Slide 1</Carousel.Item>
            <Carousel.Item index={1}>Slide 2</Carousel.Item>
            <Carousel.Item index={2}>Slide 3</Carousel.Item>
          </Carousel.ItemGroup>
        </Carousel.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: slideCount
        type: number
        label: Slide Count
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: loop
        type: boolean
        label: Loop

  - label: Toggle
    tagName: Toggle.Root
    category: Navigation
    description: A two-state button that can be on or off.
    docsUrl: https://ark-ui.com/docs/components/toggle
    snippet: |
      <Toggle.Root>
          <Toggle.Indicator>★</Toggle.Indicator>
        </Toggle.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultPressed
        type: boolean
        label: Default Pressed
      - name: disabled
        type: boolean
        label: Disabled

  - label: ToggleGroup
    tagName: ToggleGroup.Root
    category: Navigation
    description: A group of toggle buttons (single or multiple selection).
    docsUrl: https://ark-ui.com/docs/components/toggle-group
    snippet: |
      <ToggleGroup.Root defaultValue={['bold']} multiple>
          <ToggleGroup.Item value="bold">B</ToggleGroup.Item>
          <ToggleGroup.Item value="italic">I</ToggleGroup.Item>
          <ToggleGroup.Item value="underline">U</ToggleGroup.Item>
        </ToggleGroup.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: expression
        label: Default Value
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  # --- Containers & overlays ---
  - label: Dialog
    tagName: Dialog.Root
    category: Containers
    description: A modal dialog rendered above the page.
    docsUrl: https://ark-ui.com/docs/components/dialog
    snippet: |
      <Dialog.Root>
          <Dialog.Trigger>Open dialog</Dialog.Trigger>
          <Portal>
            <Dialog.Backdrop />
            <Dialog.Positioner>
              <Dialog.Content>
                <Dialog.Title>Dialog title</Dialog.Title>
                <Dialog.Description>Dialog body content goes here.</Dialog.Description>
                <Dialog.CloseTrigger>Close</Dialog.CloseTrigger>
              </Dialog.Content>
            </Dialog.Positioner>
          </Portal>
        </Dialog.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultOpen
        type: boolean
        label: Default Open
      - name: modal
        type: boolean
        label: Modal
      - name: closeOnEscape
        type: boolean
        label: Close On Escape
      - name: closeOnInteractOutside
        type: boolean
        label: Close On Interact Outside

  - label: Accordion
    tagName: Accordion.Root
    category: Containers
    description: Vertically stacked, expandable sections.
    docsUrl: https://ark-ui.com/docs/components/accordion
    snippet: |
      <Accordion.Root defaultValue={['a']}>
          <Accordion.Item value="a">
            <Accordion.ItemTrigger>
              Section A
              <Accordion.ItemIndicator>▾</Accordion.ItemIndicator>
            </Accordion.ItemTrigger>
            <Accordion.ItemContent>Content for section A</Accordion.ItemContent>
          </Accordion.Item>
          <Accordion.Item value="b">
            <Accordion.ItemTrigger>
              Section B
              <Accordion.ItemIndicator>▾</Accordion.ItemIndicator>
            </Accordion.ItemTrigger>
            <Accordion.ItemContent>Content for section B</Accordion.ItemContent>
          </Accordion.Item>
        </Accordion.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: multiple
        type: boolean
        label: Multiple
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: defaultValue
        type: expression
        label: Default Value

  - label: Popover
    tagName: Popover.Root
    category: Containers
    description: Rich floating content anchored to a trigger.
    docsUrl: https://ark-ui.com/docs/components/popover
    snippet: |
      <Popover.Root>
          <Popover.Trigger>Open popover</Popover.Trigger>
          <Popover.Positioner>
            <Popover.Content>
              <Popover.Title>Title</Popover.Title>
              <Popover.Description>Popover body content.</Popover.Description>
              <Popover.CloseTrigger>×</Popover.CloseTrigger>
            </Popover.Content>
          </Popover.Positioner>
        </Popover.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultOpen
        type: boolean
        label: Default Open
      - name: modal
        type: boolean
        label: Modal
      - name: positioning
        type: expression
        label: Positioning

  - label: Collapsible
    tagName: Collapsible.Root
    category: Containers
    description: A section that expands and collapses its content.
    docsUrl: https://ark-ui.com/docs/components/collapsible
    snippet: |
      <Collapsible.Root>
          <Collapsible.Trigger>Toggle details</Collapsible.Trigger>
          <Collapsible.Content>Hidden content revealed on toggle.</Collapsible.Content>
        </Collapsible.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultOpen
        type: boolean
        label: Default Open
      - name: disabled
        type: boolean
        label: Disabled

  - label: HoverCard
    tagName: HoverCard.Root
    category: Containers
    description: A card that opens on hover, for previews.
    docsUrl: https://ark-ui.com/docs/components/hover-card
    snippet: |
      <HoverCard.Root>
          <HoverCard.Trigger>@ark_ui</HoverCard.Trigger>
          <HoverCard.Positioner>
            <HoverCard.Content>
              <HoverCard.Arrow>
                <HoverCard.ArrowTip />
              </HoverCard.Arrow>
              Preview content
            </HoverCard.Content>
          </HoverCard.Positioner>
        </HoverCard.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: openDelay
        type: number
        label: Open Delay
      - name: closeDelay
        type: number
        label: Close Delay
      - name: positioning
        type: expression
        label: Positioning

  - label: Splitter
    tagName: Splitter.Root
    category: Containers
    description: Resizable panels separated by draggable handles.
    docsUrl: https://ark-ui.com/docs/components/splitter
    snippet: |
      <Splitter.Root panels={[{ id: 'a' }, { id: 'b' }]}>
          <Splitter.Panel id="a">Panel A</Splitter.Panel>
          <Splitter.ResizeTrigger id="a:b" />
          <Splitter.Panel id="b">Panel B</Splitter.Panel>
        </Splitter.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: panels
        type: expression
        label: Panels
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Tour
    tagName: Tour.Root
    category: Containers
    description: A guided product tour with steps.
    docsUrl: https://ark-ui.com/docs/components/tour
    snippet: |
      <Tour.Root steps={[{ id: 'step-1', title: 'Welcome', description: 'Let us show you around.' }]}>
          <Tour.Context>
            {(api) => <button onClick={() => api.start()}>Start tour</button>}
          </Tour.Context>
        </Tour.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: steps
        type: expression
        label: Steps
      - name: defaultStep
        type: number
        label: Default Step

  - label: Clipboard
    tagName: Clipboard.Root
    category: Containers
    description: Copy-to-clipboard control with feedback.
    docsUrl: https://ark-ui.com/docs/components/clipboard
    snippet: |
      <Clipboard.Root value="npm install @ark-ui/react">
          <Clipboard.Label>Install</Clipboard.Label>
          <Clipboard.Control>
            <Clipboard.Input />
            <Clipboard.Trigger>
              <Clipboard.Indicator copied="Copied!">Copy</Clipboard.Indicator>
            </Clipboard.Trigger>
          </Clipboard.Control>
        </Clipboard.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value
      - name: timeout
        type: number
        label: Timeout

  # --- Feedback & status ---
  - label: Tooltip
    tagName: Tooltip.Root
    category: Feedback
    description: A small floating label shown on hover or focus.
    docsUrl: https://ark-ui.com/docs/components/tooltip
    snippet: |
      <Tooltip.Root>
          <Tooltip.Trigger>Hover me</Tooltip.Trigger>
          <Tooltip.Positioner>
            <Tooltip.Content>
              <Tooltip.Arrow>
                <Tooltip.ArrowTip />
              </Tooltip.Arrow>
              Helpful hint
            </Tooltip.Content>
          </Tooltip.Positioner>
        </Tooltip.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: openDelay
        type: number
        label: Open Delay
      - name: closeDelay
        type: number
        label: Close Delay
      - name: positioning
        type: expression
        label: Positioning

  - label: Toast
    tagName: Toaster
    category: Feedback
    description: Transient notification messages. Pairs with createToaster.
    docsUrl: https://ark-ui.com/docs/components/toast
    snippet: |
      <Toaster toaster={createToaster({ placement: 'bottom-end' })}>
          {(toast) => (
            <Toast.Root>
              <Toast.Title>{toast.title}</Toast.Title>
              <Toast.Description>{toast.description}</Toast.Description>
              <Toast.CloseTrigger>×</Toast.CloseTrigger>
            </Toast.Root>
          )}
        </Toaster>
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
          - { label: Top start, value: top-start }
          - { label: Bottom end, value: bottom-end }
      - name: max
        type: number
        label: Max
      - name: duration
        type: number
        label: Duration

  - label: Progress
    tagName: Progress.Root
    category: Feedback
    description: A linear progress bar.
    docsUrl: https://ark-ui.com/docs/components/progress
    snippet: |
      <Progress.Root value={60}>
          <Progress.Label>Uploading…</Progress.Label>
          <Progress.Track>
            <Progress.Range />
          </Progress.Track>
          <Progress.ValueText />
        </Progress.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: number
        label: Value
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max

  - label: Avatar
    tagName: Avatar.Root
    category: Feedback
    description: A user avatar with image and text fallback.
    docsUrl: https://ark-ui.com/docs/components/avatar
    snippet: |
      <Avatar.Root>
          <Avatar.Image src="https://i.pravatar.cc/80" alt="User" />
          <Avatar.Fallback>JD</Avatar.Fallback>
        </Avatar.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: src
        type: string
        label: Image Src
      - name: name
        type: string
        label: Name

  - label: QR Code
    tagName: QrCode.Root
    category: Feedback
    description: Renders a QR code for a value.
    docsUrl: https://ark-ui.com/docs/components/qr-code
    snippet: |
      <QrCode.Root value="https://ark-ui.com">
          <QrCode.Frame>
            <QrCode.Pattern />
          </QrCode.Frame>
        </QrCode.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: string
        label: Value

  # --- Utility & behaviour ---
  - label: Presence
    tagName: Presence
    category: Utility
    description: Animates children in and out as they mount/unmount.
    docsUrl: https://ark-ui.com/docs/components/presence
    snippet: |
      <Presence present={true}>
          <div>Animated content</div>
        </Presence>
    props:
      - name: present
        type: boolean
        label: Present
      - name: children
        type: expression
        label: Content
      - name: lazyMount
        type: boolean
        label: Lazy Mount
      - name: unmountOnExit
        type: boolean
        label: Unmount On Exit

  - label: Portal
    tagName: Portal
    category: Utility
    description: Renders children into a different part of the DOM tree.
    docsUrl: https://ark-ui.com/docs/components/portal
    snippet: |
      <Portal>
          <div>Portalled content</div>
        </Portal>
    props:
      - name: children
        type: expression
        label: Content
      - name: container
        type: expression
        label: Container
      - name: disabled
        type: boolean
        label: Disabled

  - label: Format Number
    tagName: Format.Number
    category: Utility
    description: Locale-aware number, currency and percent formatting.
    docsUrl: https://ark-ui.com/docs/components/format-number
    snippet: |
      <Format.Number value={1234.56} style="currency" currency="USD" />
    props:
      - name: value
        type: number
        label: Value
      - name: style
        type: string
        label: Style
        options:
          - { label: Decimal, value: decimal }
          - { label: Currency, value: currency }
          - { label: Percent, value: percent }

  - label: Highlight
    tagName: Highlight
    category: Utility
    description: Highlights query matches within a string of text.
    docsUrl: https://ark-ui.com/docs/components/highlight
    snippet: |
      <Highlight text="The quick brown fox" query="quick" />
    props:
      - name: text
        type: string
        label: Text
      - name: query
        type: string
        label: Query

  - label: Timer
    tagName: Timer.Root
    category: Utility
    description: A countdown / count-up timer.
    docsUrl: https://ark-ui.com/docs/components/timer
    snippet: |
      <Timer.Root targetMs={60000}>
          <Timer.Area>
            <Timer.Item type="minutes" />
            <Timer.Separator>:</Timer.Separator>
            <Timer.Item type="seconds" />
          </Timer.Area>
        </Timer.Root>
    props:
      - name: children
        type: expression
        label: Content
      - name: targetMs
        type: number
        label: Target (ms)

  - label: Focus Trap
    tagName: FocusTrap
    category: Utility
    description: Traps keyboard focus within its children while active.
    docsUrl: https://ark-ui.com/docs/components/focus-trap
    snippet: |
      <FocusTrap>
          <div>
            <input placeholder="First" />
            <input placeholder="Last" />
          </div>
        </FocusTrap>
    props:
      - name: children
        type: expression
        label: Content
      - name: disabled
        type: boolean
        label: Disabled
`;
