export const BLUEPRINT_YAML = `name: Blueprint
# Palantir's Blueprint — dense, data-focused components for desktop apps.
# Needs the blueprint.css global stylesheet plus the icons font CSS.
#
# Roster verified against the package's actual exports at the pinned
# version. Two corrections from the from-memory roster: the previous pin
# (5.13.2) was never published — bumped to the latest stable 5.19.1 — and
# Blueprint's \`icon\` props take an icon *name string* (e.g. icon="search"),
# not a JSX icon import, so they are modelled as enum string props rather
# than \`type: icon\`.
source:
  npm: "@blueprintjs/core"
  version: "5.19.1"

scope:
  # Buttons
  - Button
  - AnchorButton
  - ButtonGroup
  # Text
  - H1
  - H2
  - H3
  - H4
  - H5
  - H6
  - Text
  - Code
  - Pre
  - Blockquote
  - OL
  - UL
  # Forms
  - InputGroup
  - TextArea
  - NumericInput
  - Checkbox
  - Switch
  - Radio
  - RadioGroup
  - Slider
  - RangeSlider
  - HTMLSelect
  - FormGroup
  - Label
  - FileInput
  - HTMLTable
  # Containers
  - Card
  - CardList
  - Divider
  - Collapse
  - Section
  - SectionCard
  # Feedback
  - Callout
  - Tag
  - CompoundTag
  - Spinner
  - ProgressBar
  - NonIdealState
  - Toast
  - Tooltip
  - Icon
  # Navigation
  - Tabs
  - Tab
  - Breadcrumbs
  - Breadcrumb
  - Navbar
  - NavbarGroup
  - NavbarHeading
  - NavbarDivider
  - Menu
  - MenuItem
  - MenuDivider
  # Overlays
  - Dialog
  - DialogBody
  - DialogFooter
  - Drawer
  - Popover
  - OverlayToaster

scopeNamespace: Blueprint

stylesheets:
  - "https://esm.sh/@blueprintjs/core@5.19.1/lib/css/blueprint.css"
  - "https://esm.sh/@blueprintjs/icons@5.23.0/lib/css/blueprint-icons.css"

tokens:
  colors:
    Primary: "#2d72d2"
    Success: "#238551"
    Warning: "#c87619"
    Danger: "#cd4246"

components:
  # ============================ Buttons ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button text="Button" intent="primary" />
    props:
      - name: text
        type: string
        label: Label
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Minimal, value: minimal }
          - { label: Outlined, value: outlined }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Search, value: search }
          - { label: Add, value: add }
          - { label: Edit, value: edit }
          - { label: Trash, value: trash }
          - { label: Tick, value: tick }
          - { label: Download, value: download }
          - { label: Refresh, value: refresh }
      - name: endIcon
        type: string
        label: End Icon
        options:
          - { label: None, value: "" }
          - { label: Chevron right, value: chevron-right }
          - { label: Chevron down, value: chevron-down }
          - { label: Arrow right, value: arrow-right }
          - { label: Share, value: share }
      - name: fill
        type: boolean
        label: Fill
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: AnchorButton
    tagName: AnchorButton
    category: Buttons
    snippet: <AnchorButton text="Link button" href="#" intent="primary" />
    props:
      - name: text
        type: string
        label: Label
      - name: href
        type: string
        label: Href
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Minimal, value: minimal }
          - { label: Outlined, value: outlined }
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Link, value: link }
          - { label: Share, value: share }
          - { label: Document open, value: document-open }
      - name: disabled
        type: boolean
        label: Disabled

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button text="Left" />
          <Button text="Middle" />
          <Button text="Right" />
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: minimal
        type: boolean
        label: Minimal
      - name: large
        type: boolean
        label: Large
      - name: fill
        type: boolean
        label: Fill
      - name: vertical
        type: boolean
        label: Vertical

  # ============================ Text ============================
  - label: H1
    tagName: H1
    category: Text
    snippet: <H1>Heading 1</H1>
    props:
      - name: children
        type: expression
        label: Text

  - label: H2
    tagName: H2
    category: Text
    snippet: <H2>Heading 2</H2>
    props:
      - name: children
        type: expression
        label: Text

  - label: H3
    tagName: H3
    category: Text
    snippet: <H3>Heading 3</H3>
    props:
      - name: children
        type: expression
        label: Text

  - label: H4
    tagName: H4
    category: Text
    snippet: <H4>Heading 4</H4>
    props:
      - name: children
        type: expression
        label: Text

  - label: H5
    tagName: H5
    category: Text
    snippet: <H5>Heading 5</H5>
    props:
      - name: children
        type: expression
        label: Text

  - label: H6
    tagName: H6
    category: Text
    snippet: <H6>Heading 6</H6>
    props:
      - name: children
        type: expression
        label: Text

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: ellipsize
        type: boolean
        label: Ellipsize
      - name: tagName
        type: string
        label: Tag Name

  - label: Code
    tagName: Code
    category: Text
    snippet: <Code>const x = 1;</Code>
    props:
      - name: children
        type: expression
        label: Text

  - label: Pre
    tagName: Pre
    category: Text
    snippet: <Pre>Preformatted block</Pre>
    props:
      - name: children
        type: expression
        label: Text

  - label: Blockquote
    tagName: Blockquote
    category: Text
    snippet: <Blockquote>Quoted text</Blockquote>
    props:
      - name: children
        type: expression
        label: Text

  - label: OL
    tagName: OL
    category: Text
    snippet: |
      <OL>
          <li>First</li>
          <li>Second</li>
        </OL>
    props:
      - name: children
        type: expression
        label: Items

  - label: UL
    tagName: UL
    category: Text
    snippet: |
      <UL>
          <li>First</li>
          <li>Second</li>
        </UL>
    props:
      - name: children
        type: expression
        label: Items

  # ============================ Forms ============================
  - label: InputGroup
    tagName: InputGroup
    category: Forms
    snippet: <InputGroup placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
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
      - name: leftIcon
        type: string
        label: Left Icon
        options:
          - { label: None, value: "" }
          - { label: Search, value: search }
          - { label: User, value: user }
          - { label: Envelope, value: envelope }
          - { label: Lock, value: lock }
      - name: round
        type: boolean
        label: Round
      - name: fill
        type: boolean
        label: Fill
      - name: disabled
        type: boolean
        label: Disabled

  - label: TextArea
    tagName: TextArea
    category: Forms
    snippet: <TextArea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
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
      - name: fill
        type: boolean
        label: Fill
      - name: autoResize
        type: boolean
        label: Auto Resize
      - name: disabled
        type: boolean
        label: Disabled

  - label: NumericInput
    tagName: NumericInput
    category: Forms
    snippet: <NumericInput value={10} min={0} max={100} />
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
      - name: stepSize
        type: number
        label: Step Size
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: buttonPosition
        type: string
        label: Button Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: None, value: none }
      - name: fill
        type: boolean
        label: Fill
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox label="Accept" defaultChecked />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: inline
        type: boolean
        label: Inline
      - name: large
        type: boolean
        label: Large
      - name: disabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch label="Enable" defaultChecked />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: inline
        type: boolean
        label: Inline
      - name: large
        type: boolean
        label: Large
      - name: innerLabel
        type: string
        label: Inner Label
      - name: innerLabelChecked
        type: string
        label: Inner Label (Checked)
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio label="Option" value="1" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: checked
        type: boolean
        label: Checked
      - name: inline
        type: boolean
        label: Inline
      - name: large
        type: boolean
        label: Large
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup label="Choose one" selectedValue="1">
          <Radio label="Option 1" value="1" />
          <Radio label="Option 2" value="2" />
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Radios
      - name: label
        type: string
        label: Label
      - name: inline
        type: boolean
        label: Inline
      - name: selectedValue
        type: string
        label: Selected Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider min={0} max={100} stepSize={1} value={40} />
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
      - name: stepSize
        type: number
        label: Step Size
      - name: labelStepSize
        type: number
        label: Label Step Size
      - name: vertical
        type: boolean
        label: Vertical
      - name: disabled
        type: boolean
        label: Disabled

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    snippet: <RangeSlider min={0} max={100} stepSize={1} value={[20, 60]} />
    props:
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: stepSize
        type: number
        label: Step Size
      - name: labelStepSize
        type: number
        label: Label Step Size
      - name: vertical
        type: boolean
        label: Vertical
      - name: disabled
        type: boolean
        label: Disabled

  - label: HTMLSelect
    tagName: HTMLSelect
    category: Forms
    snippet: <HTMLSelect options={['One', 'Two', 'Three']} />
    props:
      - name: value
        type: string
        label: Value
      - name: options
        type: expression
        label: Options
      - name: minimal
        type: boolean
        label: Minimal
      - name: large
        type: boolean
        label: Large
      - name: fill
        type: boolean
        label: Fill
      - name: iconName
        type: string
        label: Icon
        options:
          - { label: Double caret vertical, value: double-caret-vertical }
          - { label: Caret down, value: caret-down }
      - name: disabled
        type: boolean
        label: Disabled

  - label: FormGroup
    tagName: FormGroup
    category: Forms
    snippet: |
      <FormGroup label="Email" labelInfo="(required)" helperText="We never share it.">
          <InputGroup placeholder="you@example.com" />
        </FormGroup>
    props:
      - name: children
        type: expression
        label: Control
      - name: label
        type: string
        label: Label
      - name: helperText
        type: string
        label: Helper Text
      - name: labelInfo
        type: string
        label: Label Info
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: inline
        type: boolean
        label: Inline
      - name: disabled
        type: boolean
        label: Disabled

  - label: Label
    tagName: Label
    category: Forms
    snippet: <Label>Field label</Label>
    props:
      - name: children
        type: expression
        label: Text

  - label: FileInput
    tagName: FileInput
    category: Forms
    snippet: <FileInput text="Choose file..." />
    props:
      - name: text
        type: string
        label: Text
      - name: buttonText
        type: string
        label: Button Text
      - name: fill
        type: boolean
        label: Fill
      - name: large
        type: boolean
        label: Large
      - name: disabled
        type: boolean
        label: Disabled

  - label: HTMLTable
    tagName: HTMLTable
    category: Forms
    snippet: |
      <HTMLTable striped bordered>
          <thead>
            <tr><th>Name</th><th>Role</th></tr>
          </thead>
          <tbody>
            <tr><td>Dom White</td><td>Designer</td></tr>
          </tbody>
        </HTMLTable>
    props:
      - name: children
        type: expression
        label: Content
      - name: bordered
        type: boolean
        label: Bordered
      - name: striped
        type: boolean
        label: Striped
      - name: interactive
        type: boolean
        label: Interactive
      - name: compact
        type: boolean
        label: Compact

  # ============================ Containers ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card elevation={1}>
          <H4>Card title</H4>
          <p>Card body</p>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: elevation
        type: number
        label: Elevation
        options:
          - { label: "0", value: 0 }
          - { label: "1", value: 1 }
          - { label: "2", value: 2 }
          - { label: "3", value: 3 }
          - { label: "4", value: 4 }
      - name: interactive
        type: boolean
        label: Interactive
      - name: compact
        type: boolean
        label: Compact
      - name: selected
        type: boolean
        label: Selected

  - label: CardList
    tagName: CardList
    category: Containers
    snippet: |
      <CardList>
          <Card>First</Card>
          <Card>Second</Card>
        </CardList>
    props:
      - name: children
        type: expression
        label: Cards
      - name: bordered
        type: boolean
        label: Bordered
      - name: compact
        type: boolean
        label: Compact

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: tagName
        type: string
        label: Tag Name

  - label: Collapse
    tagName: Collapse
    category: Containers
    snippet: |
      <Collapse isOpen>
          <Card>Collapsible content</Card>
        </Collapse>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Open
      - name: keepChildrenMounted
        type: boolean
        label: Keep Children Mounted

  - label: Section
    tagName: Section
    category: Containers
    snippet: |
      <Section title="Section title" subtitle="Subtitle">
          <SectionCard>Section content</SectionCard>
        </Section>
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
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Cog, value: cog }
          - { label: Info sign, value: info-sign }
          - { label: Folder close, value: folder-close }
      - name: rightElement
        type: expression
        label: Right Element
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: compact
        type: boolean
        label: Compact

  - label: SectionCard
    tagName: SectionCard
    category: Containers
    snippet: <SectionCard>Section content</SectionCard>
    props:
      - name: children
        type: expression
        label: Content
      - name: padded
        type: boolean
        label: Padded

  # ============================ Feedback ============================
  - label: Callout
    tagName: Callout
    category: Feedback
    snippet: <Callout title="Heads up" intent="primary">Body text</Callout>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Info sign, value: info-sign }
          - { label: Warning sign, value: warning-sign }
          - { label: Tick, value: tick }
      - name: compact
        type: boolean
        label: Compact

  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag intent="primary">Tag</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: minimal
        type: boolean
        label: Minimal
      - name: large
        type: boolean
        label: Large
      - name: round
        type: boolean
        label: Round
      - name: interactive
        type: boolean
        label: Interactive
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Tag, value: tag }
          - { label: Tick, value: tick }
          - { label: Dot, value: dot }
      - name: removable
        type: boolean
        label: Removable

  - label: CompoundTag
    tagName: CompoundTag
    category: Feedback
    snippet: <CompoundTag leftContent="ENV">production</CompoundTag>
    props:
      - name: children
        type: expression
        label: Right Content
      - name: leftContent
        type: string
        label: Left Content
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: minimal
        type: boolean
        label: Minimal
      - name: large
        type: boolean
        label: Large
      - name: round
        type: boolean
        label: Round

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: size
        type: number
        label: Size
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: value
        type: number
        label: Value

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar intent="primary" value={0.6} />
    props:
      - name: value
        type: number
        label: Value
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: stripes
        type: boolean
        label: Stripes
      - name: animate
        type: boolean
        label: Animate

  - label: NonIdealState
    tagName: NonIdealState
    category: Feedback
    snippet: <NonIdealState icon="search" title="No results" description="Try a different query." />
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Search, value: search }
          - { label: Error, value: error }
          - { label: Folder open, value: folder-open }
          - { label: Inbox, value: inbox }
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: iconSize
        type: string
        label: Icon Size
        options:
          - { label: Standard, value: standard }
          - { label: Extra small, value: extra-small }

  - label: Toast
    tagName: Toast
    category: Feedback
    description: Normally dispatched via OverlayToaster; this static snippet shows the bar markup.
    snippet: <Toast message="Changes saved" intent="success" icon="tick" />
    props:
      - name: message
        type: string
        label: Message
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Tick, value: tick }
          - { label: Warning sign, value: warning-sign }
          - { label: Info sign, value: info-sign }
      - name: timeout
        type: number
        label: Timeout

  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    snippet: |
      <Tooltip content="Tooltip text" placement="top">
          <Button text="Hover me" />
        </Tooltip>
    props:
      - name: content
        type: string
        label: Content
      - name: children
        type: expression
        label: Target
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: compact
        type: boolean
        label: Compact
      - name: minimal
        type: boolean
        label: Minimal

  - label: Icon
    tagName: Icon
    category: Feedback
    snippet: <Icon icon="home" />
    props:
      - name: icon
        type: string
        label: Icon
        options:
          - { label: Home, value: home }
          - { label: Search, value: search }
          - { label: Cog, value: cog }
          - { label: User, value: user }
          - { label: Star, value: star }
          - { label: Heart, value: heart }
          - { label: Document, value: document }
          - { label: Calendar, value: calendar }
      - name: size
        type: number
        label: Size
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs id="demo-tabs">
          <Tab id="a" title="Tab A" panel={<div>Panel A</div>} />
          <Tab id="b" title="Tab B" panel={<div>Panel B</div>} />
        </Tabs>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: id
        type: string
        label: ID
      - name: large
        type: boolean
        label: Large
      - name: vertical
        type: boolean
        label: Vertical
      - name: fill
        type: boolean
        label: Fill
      - name: animate
        type: boolean
        label: Animate

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab id="a" title="Tab" panel={<div>Panel content</div>} />
    props:
      - name: title
        type: string
        label: Title
      - name: id
        type: string
        label: ID
      - name: panel
        type: expression
        label: Panel
      - name: disabled
        type: boolean
        label: Disabled

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs items={[{ text: 'Home' }, { text: 'Projects' }, { text: 'Current' }]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: minVisibleItems
        type: number
        label: Min Visible Items

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: <Breadcrumb text="Projects" href="#" icon="folder-close" />
    props:
      - name: text
        type: string
        label: Text
      - name: href
        type: string
        label: Href
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Folder close, value: folder-close }
          - { label: Document, value: document }
          - { label: Home, value: home }
      - name: current
        type: boolean
        label: Current

  - label: Navbar
    tagName: Navbar
    category: Navigation
    snippet: |
      <Navbar>
          <NavbarGroup>
            <NavbarHeading>Statecraft</NavbarHeading>
            <NavbarDivider />
            <Button variant="minimal" icon="home" text="Home" />
            <Button variant="minimal" icon="document" text="Files" />
          </NavbarGroup>
        </Navbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: fixedToTop
        type: boolean
        label: Fixed To Top

  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
      <Menu>
          <MenuItem icon="new-text-box" text="New" />
          <MenuItem icon="duplicate" text="Duplicate" />
          <MenuDivider />
          <MenuItem icon="cog" text="Settings" />
        </Menu>
    props:
      - name: children
        type: expression
        label: Items
      - name: large
        type: boolean
        label: Large

  - label: MenuItem
    tagName: MenuItem
    category: Navigation
    snippet: <MenuItem icon="document" text="Open file" />
    props:
      - name: text
        type: string
        label: Text
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Document, value: document }
          - { label: Cog, value: cog }
          - { label: Trash, value: trash }
          - { label: Duplicate, value: duplicate }
      - name: intent
        type: string
        label: Intent
        options:
          - { label: None, value: none }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Danger, value: danger }
      - name: label
        type: string
        label: Label
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled

  - label: MenuDivider
    tagName: MenuDivider
    category: Navigation
    snippet: <MenuDivider title="Section" />
    props:
      - name: title
        type: string
        label: Title

  # ============================ Overlays ============================
  - label: Dialog
    tagName: Dialog
    category: Overlays
    snippet: |
      <Dialog isOpen title="Dialog title" icon="info-sign">
          <DialogBody>Dialog content goes here.</DialogBody>
          <DialogFooter actions={<Button intent="primary" text="Close" />} />
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Info sign, value: info-sign }
          - { label: Warning sign, value: warning-sign }
      - name: isOpen
        type: boolean
        label: Open
      - name: isCloseButtonShown
        type: boolean
        label: Show Close Button

  - label: DialogBody
    tagName: DialogBody
    category: Overlays
    snippet: <DialogBody>Dialog content goes here.</DialogBody>
    props:
      - name: children
        type: expression
        label: Content
      - name: useOverflowScrollContainer
        type: boolean
        label: Overflow Scroll Container

  - label: DialogFooter
    tagName: DialogFooter
    category: Overlays
    snippet: <DialogFooter actions={<Button intent="primary" text="Save" />} />
    props:
      - name: children
        type: expression
        label: Content
      - name: actions
        type: expression
        label: Actions
      - name: minimal
        type: boolean
        label: Minimal

  - label: Drawer
    tagName: Drawer
    category: Overlays
    snippet: |
      <Drawer isOpen title="Drawer title" icon="info-sign" position="right">
          <DialogBody>Drawer content goes here.</DialogBody>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: icon
        type: string
        label: Icon
        options:
          - { label: None, value: "" }
          - { label: Info sign, value: info-sign }
          - { label: Menu, value: menu }
      - name: isOpen
        type: boolean
        label: Open
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: size
        type: string
        label: Size

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover placement="bottom" content={<Menu><MenuItem text="Item one" /><MenuItem text="Item two" /></Menu>}>
          <Button text="Open popover" />
        </Popover>
    props:
      - name: content
        type: expression
        label: Content
      - name: children
        type: expression
        label: Target
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: interactionKind
        type: string
        label: Interaction Kind
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }
          - { label: Click target, value: click-target }
          - { label: Hover target, value: hover-target }

  - label: OverlayToaster
    tagName: OverlayToaster
    category: Overlays
    description: Container for programmatic toasts; usually created via OverlayToaster.create().
    snippet: <OverlayToaster position="top" />
    props:
      - name: position
        type: string
        label: Position
        options:
          - { label: Top, value: top }
          - { label: Top left, value: top-left }
          - { label: Top right, value: top-right }
          - { label: Bottom, value: bottom }
          - { label: Bottom left, value: bottom-left }
          - { label: Bottom right, value: bottom-right }
`;
