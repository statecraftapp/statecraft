export const GESTALT_YAML = `name: Gestalt
# Pinterest's Gestalt. CSS file ships with the package.
#
# Roster verified against the package's actual exports at the pinned v156.0.0.
# Corrections from the from-memory roster: \`Callout\` and \`Card\` no longer exist
# in v156 (Callout became BannerCallout; there is no Card) — both were in the
# old scope and broken. \`Columns\` is not a component either; Gestalt's grid
# primitive is the span-based \`Column\`. Gestalt icons are a fixed string union
# of glyph names (icon="add"), so icon props are enum strings, not components.
source:
  npm: "gestalt"
  version: "156.0.0"

scope:
  # Layout
  - Box
  - Flex
  - Container
  - Column
  - Mask
  - ScrollBoundaryContainer
  - Sticky
  - Layer
  - TapArea
  # Buttons
  - Button
  - ButtonGroup
  - ButtonLink
  - IconButton
  - IconButtonLink
  - Link
  - TapAreaLink
  # Forms
  - TextField
  - TextArea
  - SelectList
  - Checkbox
  - Switch
  - NumberField
  - SearchField
  - RadioGroup
  - Fieldset
  - ComboBox
  # Feedback
  - Tag
  - Badge
  - BannerCallout
  - BannerSlim
  - BannerUpsell
  - Toast
  - Spinner
  - Status
  - Tooltip
  - Popover
  # Data display
  - Avatar
  - Divider
  - AvatarGroup
  - Image
  - Icon
  - Video
  - Datapoint
  - Table
  - List
  - Masonry
  - Collage
  # Text
  - Text
  - Heading
  - Label
  # Navigation
  - Tabs
  - SegmentedControl
  - SideNavigation
  - PageHeader
  - Dropdown
  - Pog
  # Overlays
  - Modal
  - OverlayPanel

scopeNamespace: Gestalt

stylesheets:
  - "https://esm.sh/gestalt@156.0.0/dist/gestalt.css"

tokens:
  colors:
    red: "#E60023"
    darkGray: "#111111"
    gray: "#767676"
    lightGray: "#EFEFEF"
    white: "#FFFFFF"

components:
  # ============================ Layout ============================
  - label: Box
    tagName: Box
    category: Containers
    snippet: |
      <Box padding={4} color="secondary" rounding={2}>
          Box content
        </Box>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: number
        label: Padding
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Secondary, value: secondary }
          - { label: Tertiary, value: tertiary }
          - { label: Light wash, value: lightWash }
          - { label: Dark wash, value: darkWash }
      - name: rounding
        type: string
        label: Rounding
        options:
          - { label: "0", value: 0 }
          - { label: "1", value: 1 }
          - { label: "2", value: 2 }
          - { label: "3", value: 3 }
          - { label: "4", value: 4 }
          - { label: "5", value: 5 }
          - { label: "6", value: 6 }
          - { label: "7", value: 7 }
          - { label: "8", value: 8 }
          - { label: Circle, value: circle }
          - { label: Pill, value: pill }
      - name: display
        type: string
        label: Display
        options:
          - { label: Block, value: block }
          - { label: Flex, value: flex }
          - { label: Inline block, value: inlineBlock }
          - { label: None, value: none }
      - name: borderStyle
        type: string
        label: Border Style
        options:
          - { label: Small, value: sm }
          - { label: Large, value: lg }
          - { label: Shadow, value: shadow }
          - { label: Raised top shadow, value: raisedTopShadow }
          - { label: None, value: none }

  - label: Flex
    tagName: Flex
    category: Containers
    snippet: |
      <Flex gap={2} alignItems="center">
          <Button text="One" />
          <Button text="Two" />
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
        type: number
        label: Gap
      - name: justifyContent
        type: string
        label: Justify Content
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Center, value: center }
          - { label: Between, value: between }
          - { label: Around, value: around }
          - { label: Evenly, value: evenly }
      - name: alignItems
        type: string
        label: Align Items
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Center, value: center }
          - { label: Baseline, value: baseline }
          - { label: Stretch, value: stretch }
      - name: wrap
        type: boolean
        label: Wrap

  - label: Flex.Item
    tagName: Flex.Item
    category: Containers
    snippet: <Flex.Item flex="grow"><Box color="secondary" padding={2}>Item</Box></Flex.Item>
    props:
      - name: children
        type: expression
        label: Content
      - name: flex
        type: string
        label: Flex
        options:
          - { label: Grow, value: grow }
          - { label: Shrink, value: shrink }
          - { label: None, value: none }
      - name: minWidth
        type: number
        label: Min Width

  - label: Container
    tagName: Container
    category: Containers
    snippet: |
      <Container>
          <Box color="secondary" padding={4}>Centered content</Box>
        </Container>
    props:
      - name: children
        type: expression
        label: Content

  - label: Column
    tagName: Column
    category: Containers
    snippet: |
      <Box display="flex">
          <Column span={6}><Box color="secondary" padding={2}>Left</Box></Column>
          <Column span={6}><Box color="tertiary" padding={2}>Right</Box></Column>
        </Box>
    props:
      - name: children
        type: expression
        label: Content
      - name: span
        type: number
        label: Span
      - name: smSpan
        type: number
        label: SM Span
      - name: mdSpan
        type: number
        label: MD Span
      - name: lgSpan
        type: number
        label: LG Span

  - label: Mask
    tagName: Mask
    category: Containers
    snippet: |
      <Mask rounding={8} height={120} width={120}>
          <img src="https://picsum.photos/120" alt="" />
        </Mask>
    props:
      - name: children
        type: expression
        label: Content
      - name: rounding
        type: string
        label: Rounding
        options:
          - { label: "0", value: 0 }
          - { label: "2", value: 2 }
          - { label: "4", value: 4 }
          - { label: "8", value: 8 }
          - { label: Circle, value: circle }
          - { label: Pill, value: pill }
      - name: wash
        type: boolean
        label: Wash
      - name: height
        type: number
        label: Height
      - name: width
        type: number
        label: Width

  - label: ScrollBoundaryContainer
    tagName: ScrollBoundaryContainer
    category: Containers
    snippet: |
      <ScrollBoundaryContainer height={160}>
          <Box color="secondary" padding={4}>Scrollable content</Box>
        </ScrollBoundaryContainer>
    props:
      - name: children
        type: expression
        label: Content
      - name: height
        type: number
        label: Height
      - name: overflow
        type: string
        label: Overflow
        options:
          - { label: Scroll, value: scroll }
          - { label: Scroll X, value: scrollX }
          - { label: Scroll Y, value: scrollY }
          - { label: Auto, value: auto }

  - label: Sticky
    tagName: Sticky
    category: Containers
    snippet: |
      <Sticky top={0}>
          <Box color="default" padding={2}>Sticky header</Box>
        </Sticky>
    props:
      - name: children
        type: expression
        label: Content
      - name: top
        type: number
        label: Top
      - name: bottom
        type: number
        label: Bottom

  - label: Layer
    tagName: Layer
    category: Containers
    snippet: |
      <Layer>
          <Box color="default" padding={2}>Layered content</Box>
        </Layer>
    props:
      - name: children
        type: expression
        label: Content
      - name: zIndex
        type: expression
        label: Z Index

  - label: TapArea
    tagName: TapArea
    category: Containers
    snippet: |
      <TapArea rounding={2}>
          <Box color="secondary" padding={3}>Tappable area</Box>
        </TapArea>
    props:
      - name: children
        type: expression
        label: Content
      - name: onTap
        type: expression
        label: On Tap
      - name: rounding
        type: number
        label: Rounding
      - name: tapStyle
        type: string
        label: Tap Style
        options:
          - { label: None, value: none }
          - { label: Compress, value: compress }

  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button text="Button" color="red" />
    props:
      - name: text
        type: string
        label: Text
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Red, value: red }
          - { label: Blue, value: blue }
          - { label: Transparent, value: transparent }
          - { label: Semi-transparent white, value: semiTransparentWhite }
          - { label: Transparent white text, value: transparentWhiteText }
          - { label: White, value: white }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: iconEnd
        type: string
        label: Icon End
        options:
          - { label: None, value: "" }
          - { label: Arrow down, value: arrow-down }
          - { label: Arrow forward, value: arrow-forward }
          - { label: Add, value: add }
          - { label: Check, value: check }
      - name: disabled
        type: boolean
        label: Disabled
      - name: fullWidth
        type: boolean
        label: Full Width

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button text="Cancel" />
          <Button text="Save" color="red" />
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons

  - label: ButtonLink
    tagName: ButtonLink
    category: Buttons
    snippet: <ButtonLink text="Visit" href="#" color="red" />
    props:
      - name: text
        type: string
        label: Text
      - name: href
        type: string
        label: Href
      - name: color
        type: string
        label: Color
        options:
          - { label: Gray, value: gray }
          - { label: Red, value: red }
          - { label: Blue, value: blue }
          - { label: Transparent, value: transparent }
          - { label: White, value: white }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton icon="add" accessibilityLabel="Add" />
    props:
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Add, value: add }
          - { label: Check, value: check }
          - { label: Cancel, value: cancel }
          - { label: Search, value: search }
          - { label: Edit, value: edit }
          - { label: Trash can, value: trash-can }
          - { label: Heart, value: heart }
          - { label: Share, value: share }
          - { label: Cog, value: cog }
          - { label: Ellipsis, value: ellipsis }
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: bgColor
        type: string
        label: Background Color
        options:
          - { label: Transparent, value: transparent }
          - { label: Light gray, value: lightGray }
          - { label: White, value: white }
          - { label: Red, value: red }
          - { label: Gray, value: gray }
          - { label: Transparent dark gray, value: transparentDarkGray }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }
      - name: selected
        type: boolean
        label: Selected

  - label: IconButtonLink
    tagName: IconButtonLink
    category: Buttons
    snippet: <IconButtonLink icon="visit" href="#" accessibilityLabel="Visit" />
    props:
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Visit, value: visit }
          - { label: Add, value: add }
          - { label: Share, value: share }
          - { label: Download, value: download }
      - name: href
        type: string
        label: Href
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }

  - label: Link
    tagName: Link
    category: Buttons
    snippet: <Link href="#">Link text</Link>
    props:
      - name: href
        type: string
        label: Href
      - name: children
        type: expression
        label: Content
      - name: underline
        type: string
        label: Underline
        options:
          - { label: Auto, value: auto }
          - { label: Always, value: always }
          - { label: Hover, value: hover }
          - { label: None, value: none }
      - name: externalLinkIcon
        type: string
        label: External Link Icon
        options:
          - { label: Default, value: default }
          - { label: None, value: none }
      - name: target
        type: string
        label: Target
        options:
          - { label: Self, value: self }
          - { label: Blank, value: blank }

  - label: TapAreaLink
    tagName: TapAreaLink
    category: Buttons
    snippet: |
      <TapAreaLink href="#" rounding={2}>
          <Box color="secondary" padding={3}>Tappable link area</Box>
        </TapAreaLink>
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: rounding
        type: number
        label: Rounding

  # ============================ Forms ============================
  - label: TextField
    tagName: TextField
    category: Forms
    snippet: <TextField id="tf" label="Label" placeholder="Enter value" />
    props:
      - name: id
        type: string
        label: Id
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: label
        type: string
        label: Label
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Email, value: email }
          - { label: Password, value: password }
          - { label: Number, value: number }
          - { label: URL, value: url }
          - { label: Tel, value: tel }
      - name: disabled
        type: boolean
        label: Disabled
      - name: errorMessage
        type: string
        label: Error Message

  - label: TextArea
    tagName: TextArea
    category: Forms
    snippet: <TextArea id="ta" label="Description" placeholder="Enter text" />
    props:
      - name: id
        type: string
        label: Id
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: label
        type: string
        label: Label
      - name: rows
        type: number
        label: Rows
      - name: disabled
        type: boolean
        label: Disabled
      - name: errorMessage
        type: string
        label: Error Message

  - label: SelectList
    tagName: SelectList
    category: Forms
    snippet: |
      <SelectList id="sl" label="Choose" placeholder="Select an option">
          <SelectList.Option value="a" label="Option A" />
          <SelectList.Option value="b" label="Option B" />
        </SelectList>
    props:
      - name: id
        type: string
        label: Id
      - name: children
        type: expression
        label: Options
      - name: label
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

  - label: SelectList.Option
    tagName: SelectList.Option
    category: Forms
    snippet: <SelectList.Option value="a" label="Option A" />
    props:
      - name: value
        type: string
        label: Value
      - name: label
        type: string
        label: Label
      - name: disabled
        type: boolean
        label: Disabled

  - label: SelectList.Group
    tagName: SelectList.Group
    category: Forms
    snippet: |
      <SelectList.Group label="Group">
          <SelectList.Option value="a" label="Option A" />
        </SelectList.Group>
    props:
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Options

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox id="c" label="Accept terms" />
    props:
      - name: id
        type: string
        label: Id
      - name: label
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
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch id="sw" switched />
    props:
      - name: id
        type: string
        label: Id
      - name: switched
        type: boolean
        label: Switched
      - name: disabled
        type: boolean
        label: Disabled

  - label: NumberField
    tagName: NumberField
    category: Forms
    snippet: <NumberField id="nf" label="Quantity" placeholder="0" />
    props:
      - name: id
        type: string
        label: Id
      - name: value
        type: number
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: label
        type: string
        label: Label
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step

  - label: SearchField
    tagName: SearchField
    category: Forms
    snippet: <SearchField id="sf" accessibilityLabel="Search" placeholder="Search" />
    props:
      - name: id
        type: string
        label: Id
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup id="rg" legend="Choose one">
          <RadioGroup.RadioButton id="ra" value="a" label="Option A" />
          <RadioGroup.RadioButton id="rb" value="b" label="Option B" />
        </RadioGroup>
    props:
      - name: legend
        type: string
        label: Legend
      - name: id
        type: string
        label: Id
      - name: children
        type: expression
        label: Radios
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Column, value: column }
          - { label: Row, value: row }

  - label: RadioGroup.RadioButton
    tagName: RadioGroup.RadioButton
    category: Forms
    snippet: <RadioGroup.RadioButton id="r1" value="a" label="Option" />
    props:
      - name: id
        type: string
        label: Id
      - name: value
        type: string
        label: Value
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }

  - label: Fieldset
    tagName: Fieldset
    category: Forms
    snippet: |
      <Fieldset id="fs" legend="Preferences">
          <Flex direction="column" gap={2}>
            <Checkbox id="f1" label="Option A" />
            <Checkbox id="f2" label="Option B" />
          </Flex>
        </Fieldset>
    props:
      - name: legend
        type: string
        label: Legend
      - name: children
        type: expression
        label: Content
      - name: id
        type: string
        label: Id

  - label: ComboBox
    tagName: ComboBox
    category: Forms
    snippet: |
      <ComboBox id="cb" label="Choose" placeholder="Select" options={[{ label: 'Option A', value: 'a' }, { label: 'Option B', value: 'b' }]} />
    props:
      - name: id
        type: string
        label: Id
      - name: label
        type: string
        label: Label
      - name: options
        type: expression
        label: Options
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

  # ============================ Feedback ============================
  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag text="New" onRemove={() => {}} accessibilityRemoveIconLabel="Remove" />
    props:
      - name: text
        type: string
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Default, value: default }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
      - name: disabled
        type: boolean
        label: Disabled
      - name: onRemove
        type: expression
        label: On Remove

  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge text="New" type="info" />
    props:
      - name: text
        type: string
        label: Text
      - name: type
        type: string
        label: Type
        options:
          - { label: Info, value: info }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
          - { label: Neutral, value: neutral }
          - { label: Dark wash, value: darkWash }
          - { label: Light wash, value: lightWash }
      - name: position
        type: string
        label: Position
        options:
          - { label: Middle, value: middle }
          - { label: Top, value: top }

  - label: BannerCallout
    tagName: BannerCallout
    category: Feedback
    snippet: <BannerCallout type="info" title="Heads up" message="Details go here." iconAccessibilityLabel="Info" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Info, value: info }
          - { label: Recommendation, value: recommendation }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: title
        type: string
        label: Title
      - name: message
        type: expression
        label: Message
      - name: iconAccessibilityLabel
        type: string
        label: Icon Accessibility Label
      - name: dismissButton
        type: expression
        label: Dismiss Button
      - name: primaryAction
        type: expression
        label: Primary Action

  - label: BannerSlim
    tagName: BannerSlim
    category: Feedback
    snippet: <BannerSlim type="info" message="A short inline message." iconAccessibilityLabel="Info" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Neutral, value: neutral }
          - { label: Info, value: info }
          - { label: Recommendation, value: recommendation }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Error, value: error }
      - name: message
        type: expression
        label: Message
      - name: iconAccessibilityLabel
        type: string
        label: Icon Accessibility Label

  - label: BannerUpsell
    tagName: BannerUpsell
    category: Feedback
    snippet: <BannerUpsell title="Give $30, get $60" message="Invite a friend to get started." />
    props:
      - name: title
        type: string
        label: Title
      - name: message
        type: expression
        label: Message
      - name: imageData
        type: expression
        label: Image Data
      - name: primaryAction
        type: expression
        label: Primary Action

  - label: Toast
    tagName: Toast
    category: Feedback
    snippet: <Toast text="Changes saved" />
    props:
      - name: text
        type: expression
        label: Text
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: default }
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Progress, value: progress }
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: dismissButton
        type: expression
        label: Dismiss Button

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner show accessibilityLabel="Loading" />
    props:
      - name: show
        type: boolean
        label: Show
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }

  - label: Status
    tagName: Status
    category: Feedback
    snippet: <Status type="ok" title="Complete" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Unstarted, value: unstarted }
          - { label: In progress, value: inProgress }
          - { label: Halted, value: halted }
          - { label: OK, value: ok }
          - { label: Problem, value: problem }
          - { label: Canceled, value: canceled }
          - { label: Warning, value: warning }
      - name: title
        type: string
        label: Title
      - name: subtext
        type: string
        label: Subtext

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip text="More information">
          <IconButton icon="info-circle" accessibilityLabel="Info" />
        </Tooltip>
    props:
      - name: text
        type: string
        label: Text
      - name: children
        type: expression
        label: Trigger
      - name: idealDirection
        type: string
        label: Ideal Direction
        options:
          - { label: Up, value: up }
          - { label: Right, value: right }
          - { label: Down, value: down }
          - { label: Left, value: left }

  - label: Popover
    tagName: Popover
    category: Feedback
    description: Anchored overlay — renders relative to an anchor ref in real usage.
    snippet: |
      <Popover anchor={null} onDismiss={() => {}} idealDirection="down">
          <Box padding={3}>Popover content</Box>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: idealDirection
        type: string
        label: Ideal Direction
        options:
          - { label: Up, value: up }
          - { label: Right, value: right }
          - { label: Down, value: down }
          - { label: Left, value: left }
      - name: color
        type: string
        label: Color
        options:
          - { label: White, value: white }
          - { label: Dark gray, value: darkGray }
          - { label: Blue, value: blue }
          - { label: Red, value: red }
      - name: showCaret
        type: boolean
        label: Show Caret

  # ============================ Data display ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="Dom White" size="md" />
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
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }
      - name: outline
        type: boolean
        label: Outline
      - name: verified
        type: boolean
        label: Verified

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup accessibilityLabel="Collaborators" collaborators={[{ name: 'Dom White' }, { name: 'Ada Lovelace' }]} />
    props:
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: collaborators
        type: expression
        label: Collaborators
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Fit, value: fit }
      - name: addCollaborators
        type: boolean
        label: Add Collaborators

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image alt="Image" src="https://picsum.photos/320/180" naturalWidth={320} naturalHeight={180} />
    props:
      - name: alt
        type: string
        label: Alt
      - name: src
        type: string
        label: Source
      - name: naturalWidth
        type: number
        label: Natural Width
      - name: naturalHeight
        type: number
        label: Natural Height
      - name: fit
        type: string
        label: Fit
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
          - { label: None, value: none }

  - label: Icon
    tagName: Icon
    category: Data
    snippet: <Icon icon="heart" accessibilityLabel="Heart" />
    props:
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Heart, value: heart }
          - { label: Add, value: add }
          - { label: Check, value: check }
          - { label: Search, value: search }
          - { label: Star, value: star }
          - { label: Person, value: person }
          - { label: Pin, value: pin }
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Info, value: info }
          - { label: Inverse, value: inverse }
      - name: size
        type: number
        label: Size

  - label: Video
    tagName: Video
    category: Data
    description: Heavy media component — minimal static example.
    snippet: <Video accessibilityProgressBarLabel="Progress" src="https://media.w3.org/2010/05/sintel/trailer.mp4" aspectRatio={1.77} controls />
    props:
      - name: accessibilityProgressBarLabel
        type: string
        label: Progress Bar Label
      - name: src
        type: string
        label: Source
      - name: aspectRatio
        type: number
        label: Aspect Ratio
      - name: controls
        type: boolean
        label: Controls

  - label: Datapoint
    tagName: Datapoint
    category: Data
    snippet: <Datapoint title="Total impressions" value="1.5M" />
    props:
      - name: title
        type: string
        label: Title
      - name: value
        type: string
        label: Value
      - name: trend
        type: expression
        label: Trend
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: Table
    tagName: Table
    category: Data
    snippet: |
      <Table accessibilityLabel="Team">
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell><Text weight="bold">Name</Text></Table.HeaderCell>
              <Table.HeaderCell><Text weight="bold">Role</Text></Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            <Table.Row>
              <Table.Cell><Text>Dom White</Text></Table.Cell>
              <Table.Cell><Text>Designer</Text></Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: borderStyle
        type: string
        label: Border Style
        options:
          - { label: Small, value: sm }
          - { label: None, value: none }
      - name: maxHeight
        type: number
        label: Max Height

  - label: List
    tagName: List
    category: Data
    snippet: |
      <List label="Steps">
          <List.Item text="First item" />
          <List.Item text="Second item" />
        </List>
    props:
      - name: label
        type: expression
        label: Label
      - name: children
        type: expression
        label: Items
      - name: type
        type: string
        label: Type
        options:
          - { label: Bare, value: bare }
          - { label: Ordered, value: ordered }
          - { label: Unordered, value: unordered }
      - name: spacing
        type: string
        label: Spacing
        options:
          - { label: Regular, value: regular }
          - { label: Condensed, value: condensed }

  - label: List.Item
    tagName: List.Item
    category: Data
    snippet: <List.Item text="List item" />
    props:
      - name: text
        type: expression
        label: Text
      - name: children
        type: expression
        label: Content

  - label: Masonry
    tagName: Masonry
    category: Data
    description: Virtualized grid — minimal static example.
    snippet: |
      <Masonry columnWidth={120} gutterWidth={8} items={[{ color: '#E60023' }, { color: '#111111' }]} renderItem={({ data }) => <Box color="secondary" height={120} />} />
    props:
      - name: items
        type: expression
        label: Items
      - name: columnWidth
        type: number
        label: Column Width
      - name: gutterWidth
        type: number
        label: Gutter Width

  - label: Collage
    tagName: Collage
    category: Data
    description: Image collage — minimal static example.
    snippet: <Collage columns={2} height={200} width={200} renderImage={({ index }) => <Box color="secondary" height="100%" width="100%" />} />
    props:
      - name: columns
        type: number
        label: Columns
      - name: height
        type: number
        label: Height
      - name: width
        type: number
        label: Width
      - name: renderImage
        type: expression
        label: Render Image

  # ============================ Text ============================
  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "100", value: 100 }
          - { label: "200", value: 200 }
          - { label: "300", value: 300 }
          - { label: "400", value: 400 }
          - { label: "500", value: 500 }
          - { label: "600", value: 600 }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Normal, value: normal }
          - { label: Bold, value: bold }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Inverse, value: inverse }
          - { label: Link, value: link }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Center, value: center }
          - { label: Force left, value: forceLeft }
          - { label: Force right, value: forceRight }

  - label: Heading
    tagName: Heading
    category: Text
    snippet: <Heading size="500">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: "100", value: 100 }
          - { label: "200", value: 200 }
          - { label: "300", value: 300 }
          - { label: "400", value: 400 }
          - { label: "500", value: 500 }
          - { label: "600", value: 600 }
      - name: color
        type: string
        label: Color
        options:
          - { label: Default, value: default }
          - { label: Subtle, value: subtle }
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Warning, value: warning }
          - { label: Inverse, value: inverse }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: End, value: end }
          - { label: Center, value: center }

  - label: Label
    tagName: Label
    category: Text
    snippet: <Label htmlFor="field">Field label</Label>
    props:
      - name: htmlFor
        type: string
        label: For
      - name: children
        type: expression
        label: Text

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs activeTabIndex={0} tabs={[{ href: '#', text: 'Boards' }, { href: '#', text: 'Pins' }]} onChange={() => {}} />
    props:
      - name: activeTabIndex
        type: number
        label: Active Tab Index
      - name: tabs
        type: expression
        label: Tabs
      - name: wrap
        type: boolean
        label: Wrap
      - name: bgColor
        type: string
        label: Background Color
        options:
          - { label: Default, value: default }
          - { label: Transparent, value: transparent }

  - label: SegmentedControl
    tagName: SegmentedControl
    category: Navigation
    snippet: <SegmentedControl items={['Day', 'Week', 'Month']} selectedItemIndex={0} onChange={() => {}} />
    props:
      - name: items
        type: expression
        label: Items
      - name: selectedItemIndex
        type: number
        label: Selected Item Index
      - name: size
        type: string
        label: Size
        options:
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: responsive
        type: boolean
        label: Responsive

  - label: SideNavigation
    tagName: SideNavigation
    category: Navigation
    snippet: |
      <SideNavigation accessibilityLabel="Main navigation">
          <SideNavigation.TopItem href="#" label="Dashboard" />
          <SideNavigation.TopItem href="#" label="Reports" />
        </SideNavigation>
    props:
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: children
        type: expression
        label: Items
      - name: header
        type: expression
        label: Header
      - name: showBorder
        type: boolean
        label: Show Border

  - label: SideNavigation.TopItem
    tagName: SideNavigation.TopItem
    category: Navigation
    snippet: <SideNavigation.TopItem href="#" label="Dashboard" />
    props:
      - name: label
        type: string
        label: Label
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Home, value: home }
          - { label: Graph bar, value: graph-bar }
          - { label: Cog, value: cog }
      - name: active
        type: string
        label: Active
        options:
          - { label: Page, value: page }
          - { label: Section, value: section }

  - label: PageHeader
    tagName: PageHeader
    category: Navigation
    snippet: <PageHeader title="Boards" subtext="123 boards" />
    props:
      - name: title
        type: string
        label: Title
      - name: subtext
        type: string
        label: Subtext
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: badge
        type: expression
        label: Badge

  - label: Dropdown
    tagName: Dropdown
    category: Navigation
    description: Anchored menu — renders relative to an anchor ref in real usage.
    snippet: |
      <Dropdown id="dd" anchor={null} onDismiss={() => {}}>
          <Dropdown.Item option={{ value: 'edit', label: 'Edit' }} onSelect={() => {}} />
          <Dropdown.Item option={{ value: 'delete', label: 'Delete' }} onSelect={() => {}} />
        </Dropdown>
    props:
      - name: children
        type: expression
        label: Items
      - name: id
        type: string
        label: Id
      - name: anchor
        type: expression
        label: Anchor
      - name: idealDirection
        type: string
        label: Ideal Direction
        options:
          - { label: Up, value: up }
          - { label: Right, value: right }
          - { label: Down, value: down }
          - { label: Left, value: left }

  - label: Dropdown.Item
    tagName: Dropdown.Item
    category: Navigation
    snippet: |
      <Dropdown.Item option={{ value: 'edit', label: 'Edit' }} onSelect={() => {}} />
    props:
      - name: option
        type: expression
        label: Option
      - name: label
        type: string
        label: Label
      - name: children
        type: expression
        label: Content

  - label: Pog
    tagName: Pog
    category: Navigation
    snippet: <Pog icon="add" />
    props:
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Add, value: add }
          - { label: Check, value: check }
          - { label: Heart, value: heart }
          - { label: Share, value: share }
      - name: bgColor
        type: string
        label: Background Color
        options:
          - { label: Transparent, value: transparent }
          - { label: Light gray, value: lightGray }
          - { label: White, value: white }
          - { label: Gray, value: gray }
          - { label: Red, value: red }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
          - { label: XL, value: xl }
      - name: selected
        type: boolean
        label: Selected

  # ============================ Overlays ============================
  - label: Modal
    tagName: Modal
    category: Overlays
    snippet: |
      <Modal accessibilityModalLabel="Create board" heading="Create board" size="sm" onDismiss={() => {}}>
          <Box padding={4}>Modal content goes here.</Box>
        </Modal>
    props:
      - name: accessibilityModalLabel
        type: string
        label: Accessibility Label
      - name: heading
        type: string
        label: Heading
      - name: children
        type: expression
        label: Content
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
          - { label: Center, value: center }

  - label: OverlayPanel
    tagName: OverlayPanel
    category: Overlays
    snippet: |
      <OverlayPanel accessibilityLabel="Edit details" heading="Edit details" size="sm" onDismiss={() => {}}>
          <Box padding={4}>Panel content goes here.</Box>
        </OverlayPanel>
    props:
      - name: accessibilityLabel
        type: string
        label: Accessibility Label
      - name: heading
        type: string
        label: Heading
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: footer
        type: expression
        label: Footer
`;
