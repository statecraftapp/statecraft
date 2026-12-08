export const GROMMET_YAML = `name: Grommet
# Grommet — layout-first React components with strong accessibility. Uses
# styled-components internally, so we declare \`styleCache: styled-components\`
# — the resolver wraps the preview in a StyleSheetManager whose target is
# the iframe head, keeping injected styles out of the host document.
source:
  npm: "grommet"
  version: "2.46.1"

styleCache:
  kind: styled-components

scope:
  - Grommet
  - Box
  - Grid
  - Stack
  - Main
  - Header
  - Footer
  - Nav
  - Sidebar
  - Page
  - PageContent
  - Layer
  - Collapsible
  - Heading
  - Paragraph
  - Text
  - Anchor
  - Markdown
  - Button
  - TextInput
  - TextArea
  - Select
  - CheckBox
  - RangeInput
  - RadioButtonGroup
  - RadioButton
  - CheckBoxGroup
  - MaskedInput
  - DateInput
  - FileInput
  - Form
  - FormField
  - DropButton
  - Menu
  - RangeSelector
  - Meter
  - Chart
  - Distribution
  - DataChart
  - Diagram
  - Avatar
  - Image
  - Video
  - Carousel
  - Calendar
  - Clock
  - Spinner
  - Card
  - CardHeader
  - CardBody
  - CardFooter
  - Tag
  - Notification
  - DataTable
  - Table
  - TableHeader
  - TableBody
  - TableRow
  - TableCell
  - List
  - Accordion
  - AccordionPanel
  - Tabs
  - Tab
  - NameValueList
  - NameValuePair
  - Pagination
  - Tip

scopeNamespace: Grommet

providers:
  - import: Grommet
    props:
      full: true
      style:
        minHeight: "100%"

tokens:
  colors:
    Brand: "#7D4CDB"
    Accent1: "#6FFFB0"
    Accent2: "#FD6FFF"
    Neutral1: "#00873D"
    Status: "#FFAA15"

components:
  - label: Box
    tagName: Box
    category: Layout
    snippet: |
      <Box pad="medium" background="light-1">
          <Text>Content</Text>
        </Box>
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
          - { label: Row responsive, value: row-responsive }
      - name: pad
        type: string
        label: Pad
        options:
          - { label: xsmall, value: xsmall }
          - { label: small, value: small }
          - { label: medium, value: medium }
          - { label: large, value: large }
      - name: gap
        type: string
        label: Gap
        options:
          - { label: xsmall, value: xsmall }
          - { label: small, value: small }
          - { label: medium, value: medium }
          - { label: large, value: large }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Stretch, value: stretch }
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: Between, value: between }
          - { label: End, value: end }
      - name: background
        type: string
        label: Background
      - name: border
        type: boolean
        label: Border
      - name: round
        type: boolean
        label: Round

  - label: Grid
    tagName: Grid
    category: Layout
    snippet: |
      <Grid columns={['1/2', '1/2']} gap="small">
          <Box pad="small" background="light-2">Cell 1</Box>
          <Box pad="small" background="light-3">Cell 2</Box>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: columns
        type: string
        label: Columns
      - name: rows
        type: string
        label: Rows
      - name: gap
        type: string
        label: Gap
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: areas
        type: expression
        label: Areas

  - label: Stack
    tagName: Stack
    category: Layout
    snippet: |
      <Stack anchor="center">
          <Box width="small" height="small" background="light-3" />
          <Text>Stacked</Text>
        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: anchor
        type: string
        label: Anchor
        options:
          - { label: Center, value: center }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: guidingChild
        type: string
        label: Guiding child

  - label: Main
    tagName: Main
    category: Layout
    snippet: |
      <Main pad="medium">
          <Text>Main content</Text>
        </Main>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: fill
        type: boolean
        label: Fill

  - label: Header
    tagName: Header
    category: Layout
    snippet: |
      <Header pad="small" background="brand">
          <Text>App Title</Text>
        </Header>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: background
        type: string
        label: Background
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Between, value: between }
          - { label: Center, value: center }

  - label: Footer
    tagName: Footer
    category: Layout
    snippet: |
      <Footer pad="small" background="light-2">
          <Text>Footer text</Text>
        </Footer>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: background
        type: string
        label: Background

  - label: Nav
    tagName: Nav
    category: Layout
    snippet: |
      <Nav direction="row" gap="small">
          <Anchor href="#" label="Home" />
          <Anchor href="#" label="About" />
        </Nav>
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
        type: string
        label: Gap
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Sidebar
    tagName: Sidebar
    category: Layout
    snippet: |
      <Sidebar background="light-1" pad="small">
          <Text>Sidebar</Text>
        </Sidebar>
    props:
      - name: children
        type: expression
        label: Content
      - name: background
        type: string
        label: Background
      - name: width
        type: string
        label: Width
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Page
    tagName: Page
    category: Layout
    snippet: |
      <Page kind="narrow">
          <PageContent>
            <Text>Page content</Text>
          </PageContent>
        </Page>
    props:
      - name: children
        type: expression
        label: Content
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Narrow, value: narrow }
          - { label: Wide, value: wide }
          - { label: Full, value: full }

  - label: PageContent
    tagName: PageContent
    category: Layout
    snippet: |
      <PageContent>
          <Text>Content here</Text>
        </PageContent>
    props:
      - name: children
        type: expression
        label: Content

  - label: Layer
    tagName: Layer
    category: Layout
    snippet: |
      <Layer position="center" modal={false}>
          <Box pad="medium">
            <Text>Layer content</Text>
          </Box>
        </Layer>
    props:
      - name: children
        type: expression
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Center, value: center }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
          - { label: Right, value: right }
      - name: modal
        type: boolean
        label: Modal
      - name: full
        type: boolean
        label: Full

  - label: Collapsible
    tagName: Collapsible
    category: Layout
    snippet: |
      <Collapsible open={true} direction="vertical">
          <Box pad="small" background="light-2">
            <Text>Collapsed content</Text>
          </Box>
        </Collapsible>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }

  - label: Heading
    tagName: Heading
    category: Typography
    snippet: <Heading level="2">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: level
        type: string
        label: Level
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
          - { label: "6", value: "6" }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Xlarge, value: xlarge }
      - name: color
        type: string
        label: Color
      - name: margin
        type: string
        label: Margin

  - label: Paragraph
    tagName: Paragraph
    category: Typography
    snippet: <Paragraph>Body paragraph text here.</Paragraph>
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
          - { label: Xlarge, value: xlarge }
      - name: color
        type: string
        label: Color
      - name: margin
        type: string
        label: Margin

  - label: Text
    tagName: Text
    category: Typography
    snippet: <Text>Text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: size
        type: string
        label: Size
        options:
          - { label: Xsmall, value: xsmall }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Xlarge, value: xlarge }
      - name: weight
        type: string
        label: Weight
        options:
          - { label: Normal, value: normal }
          - { label: Bold, value: bold }
      - name: color
        type: string
        label: Color

  - label: Anchor
    tagName: Anchor
    category: Typography
    snippet: <Anchor href="#" label="Link" />
    props:
      - name: children
        type: expression
        label: Content
      - name: href
        type: string
        label: Href
      - name: label
        type: string
        label: Label
      - name: color
        type: string
        label: Color
      - name: disabled
        type: boolean
        label: Disabled

  - label: Markdown
    tagName: Markdown
    category: Typography
    snippet: <Markdown>{'# Title'}</Markdown>
    props:
      - name: children
        type: expression
        label: Content

  - label: Button
    tagName: Button
    category: Controls
    snippet: <Button label="Button" primary />
    props:
      - name: label
        type: string
        label: Label
      - name: primary
        type: boolean
        label: Primary
      - name: secondary
        type: boolean
        label: Secondary
      - name: color
        type: string
        label: Color
      - name: icon
        type: string
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: active
        type: boolean
        label: Active

  - label: TextInput
    tagName: TextInput
    category: Controls
    snippet: <TextInput placeholder="Enter value" />
    props:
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
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled
      - name: icon
        type: string
        label: Icon
      - name: reverse
        type: boolean
        label: Reverse

  - label: TextArea
    tagName: TextArea
    category: Controls
    snippet: <TextArea placeholder="Enter text..." />
    props:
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
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: resize
        type: string
        label: Resize
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
          - { label: None, value: none }
      - name: fill
        type: boolean
        label: Fill
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Controls
    snippet: <Select options={['small', 'medium', 'large']} placeholder="Pick size" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: multiple
        type: boolean
        label: Multiple
      - name: searchPlaceholder
        type: string
        label: Search placeholder

  - label: CheckBox
    tagName: CheckBox
    category: Controls
    snippet: <CheckBox label="Accept" />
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
      - name: toggle
        type: boolean
        label: Toggle
      - name: indeterminate
        type: boolean
        label: Indeterminate

  - label: RangeInput
    tagName: RangeInput
    category: Controls
    snippet: <RangeInput min={0} max={100} value={40} />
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

  - label: RadioButtonGroup
    tagName: RadioButtonGroup
    category: Controls
    snippet: <RadioButtonGroup name="size" options={['small', 'medium', 'large']} value="medium" />
    props:
      - name: name
        type: string
        label: Name
      - name: options
        type: expression
        label: Options
      - name: value
        type: string
        label: Value

  - label: RadioButton
    tagName: RadioButton
    category: Controls
    snippet: <RadioButton name="opt" label="Option" checked={false} />
    props:
      - name: name
        type: string
        label: Name
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled

  - label: CheckBoxGroup
    tagName: CheckBoxGroup
    category: Controls
    snippet: <CheckBoxGroup options={['Option A', 'Option B', 'Option C']} value={[]} />
    props:
      - name: options
        type: expression
        label: Options
      - name: value
        type: expression
        label: Value

  - label: MaskedInput
    tagName: MaskedInput
    category: Controls
    snippet: <MaskedInput placeholder="Enter value" />
    props:
      - name: value
        type: string
        label: Value
      - name: mask
        type: expression
        label: Mask
      - name: placeholder
        type: string
        label: Placeholder

  - label: DateInput
    tagName: DateInput
    category: Controls
    snippet: <DateInput format="mm/dd/yyyy" value="" />
    props:
      - name: value
        type: string
        label: Value
      - name: format
        type: string
        label: Format
      - name: inline
        type: boolean
        label: Inline

  - label: FileInput
    tagName: FileInput
    category: Controls
    snippet: <FileInput />
    props:
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form
    tagName: Form
    category: Controls
    snippet: |
      <Form>
          <FormField label="Name" name="name">
            <TextInput name="name" placeholder="Your name" />
          </FormField>
          <Button type="submit" label="Submit" primary />
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: expression
        label: Value

  - label: FormField
    tagName: FormField
    category: Controls
    snippet: |
      <FormField label="Email" name="email">
          <TextInput name="email" placeholder="you@example.com" />
        </FormField>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label
      - name: name
        type: string
        label: Name
      - name: required
        type: boolean
        label: Required
      - name: error
        type: string
        label: Error
      - name: help
        type: string
        label: Help

  - label: DropButton
    tagName: DropButton
    category: Controls
    snippet: |
      <DropButton label="Open" dropContent={<Box pad="small"><Text>Drop content</Text></Box>} />
    props:
      - name: label
        type: string
        label: Label
      - name: icon
        type: string
        label: Icon
      - name: dropContent
        type: expression
        label: Drop content
      - name: dropAlign
        type: expression
        label: Drop align

  - label: Menu
    tagName: Menu
    category: Controls
    snippet: |
      <Menu label="Actions" items={[{ label: 'Edit' }, { label: 'Delete' }]} />
    props:
      - name: label
        type: string
        label: Label
      - name: items
        type: expression
        label: Items
      - name: icon
        type: string
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: RangeSelector
    tagName: RangeSelector
    category: Controls
    snippet: <RangeSelector min={0} max={100} values={[20, 80]} />
    props:
      - name: values
        type: expression
        label: Values
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max

  - label: Meter
    tagName: Meter
    category: Visualizations
    snippet: |
      <Meter values={[{ value: 50 }]} max={100} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: type
        type: string
        label: Type
        options:
          - { label: Bar, value: bar }
          - { label: Circle, value: circle }
          - { label: Pie, value: pie }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Full, value: full }
      - name: thickness
        type: string
        label: Thickness
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: color
        type: string
        label: Color
      - name: round
        type: boolean
        label: Round

  - label: Chart
    tagName: Chart
    category: Visualizations
    snippet: <Chart values={[[0, 10], [1, 20], [2, 15]]} type="bar" />
    props:
      - name: values
        type: expression
        label: Values
      - name: bounds
        type: expression
        label: Bounds
      - name: type
        type: string
        label: Type
        options:
          - { label: Bar, value: bar }
          - { label: Line, value: line }
          - { label: Area, value: area }
          - { label: Point, value: point }
      - name: color
        type: string
        label: Color
      - name: thickness
        type: string
        label: Thickness
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Distribution
    tagName: Distribution
    category: Visualizations
    snippet: |
      <Distribution values={[{ value: 40, label: 'A' }, { value: 30, label: 'B' }, { value: 30, label: 'C' }]} />
    props:
      - name: values
        type: expression
        label: Values
      - name: basis
        type: string
        label: Basis
        options:
          - { label: Full, value: full }
          - { label: Medium, value: medium }

  - label: DataChart
    tagName: DataChart
    category: Visualizations
    snippet: |
      <DataChart data={[{ date: '2023-01', amount: 10 }, { date: '2023-02', amount: 20 }]} series={['date', 'amount']} />
    props:
      - name: data
        type: expression
        label: Data
      - name: series
        type: expression
        label: Series
      - name: chart
        type: expression
        label: Chart

  - label: Diagram
    tagName: Diagram
    category: Visualizations
    snippet: |
      <Diagram connections={[{ fromTarget: 'a', toTarget: 'b' }]} />
    props:
      - name: connections
        type: expression
        label: Connections

  - label: Avatar
    tagName: Avatar
    category: Media
    snippet: <Avatar background="brand">DW</Avatar>
    props:
      - name: children
        type: expression
        label: Content
      - name: src
        type: string
        label: Src
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Xlarge, value: xlarge }
      - name: background
        type: string
        label: Background
      - name: border
        type: boolean
        label: Border

  - label: Image
    tagName: Image
    category: Media
    snippet: <Image src="https://via.placeholder.com/200x150" alt="placeholder" />
    props:
      - name: src
        type: string
        label: Src
      - name: fit
        type: string
        label: Fit
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
      - name: fill
        type: boolean
        label: Fill
      - name: alt
        type: string
        label: Alt

  - label: Video
    tagName: Video
    category: Media
    snippet: <Video controls="over" />
    props:
      - name: controls
        type: string
        label: Controls
        options:
          - { label: Over, value: over }
          - { label: Below, value: below }
      - name: fit
        type: string
        label: Fit
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
      - name: autoPlay
        type: boolean
        label: Auto play
      - name: loop
        type: boolean
        label: Loop

  - label: Carousel
    tagName: Carousel
    category: Media
    snippet: |
      <Carousel controls="arrows">
          <Box pad="medium" background="light-2"><Text>Slide 1</Text></Box>
          <Box pad="medium" background="light-3"><Text>Slide 2</Text></Box>
        </Carousel>
    props:
      - name: children
        type: expression
        label: Content
      - name: controls
        type: string
        label: Controls
        options:
          - { label: Arrows, value: arrows }
          - { label: Selectors, value: selectors }
      - name: play
        type: number
        label: Play interval

  - label: Calendar
    tagName: Calendar
    category: Media
    snippet: <Calendar date="2024-01-15" size="medium" />
    props:
      - name: date
        type: string
        label: Date
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: range
        type: boolean
        label: Range

  - label: Clock
    tagName: Clock
    category: Media
    snippet: <Clock type="digital" size="medium" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Analog, value: analog }
          - { label: Digital, value: digital }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: run
        type: string
        label: Run
        options:
          - { label: Forward, value: forward }
          - { label: Backward, value: backward }

  - label: Spinner
    tagName: Spinner
    category: Media
    snippet: <Spinner size="medium" />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: color
        type: string
        label: Color

  - label: Card
    tagName: Card
    category: Data display
    snippet: |
      <Card background="light-1" pad="medium">
          <CardHeader pad="small"><Text weight="bold">Card Title</Text></CardHeader>
          <CardBody pad="small"><Text>Card body content</Text></CardBody>
          <CardFooter pad="small"><Text size="small">Footer</Text></CardFooter>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: background
        type: string
        label: Background
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: elevation
        type: string
        label: Elevation
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: round
        type: boolean
        label: Round
      - name: gap
        type: string
        label: Gap
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: CardHeader
    tagName: CardHeader
    category: Data display
    snippet: |
      <CardHeader pad="small">
          <Text weight="bold">Card Title</Text>
        </CardHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: background
        type: string
        label: Background

  - label: CardBody
    tagName: CardBody
    category: Data display
    snippet: |
      <CardBody pad="small">
          <Text>Card body content</Text>
        </CardBody>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: CardFooter
    tagName: CardFooter
    category: Data display
    snippet: |
      <CardFooter pad="small">
          <Text size="small">Footer</Text>
        </CardFooter>
    props:
      - name: children
        type: expression
        label: Content
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
      - name: background
        type: string
        label: Background

  - label: Tag
    tagName: Tag
    category: Data display
    snippet: <Tag name="Status" value="Online" />
    props:
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: Xsmall, value: xsmall }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: onRemove
        type: expression
        label: On remove

  - label: Notification
    tagName: Notification
    category: Data display
    snippet: <Notification title="Done" message="Succeeded" status="normal" />
    props:
      - name: title
        type: string
        label: Title
      - name: message
        type: string
        label: Message
      - name: status
        type: string
        label: Status
        options:
          - { label: Normal, value: normal }
          - { label: Warning, value: warning }
          - { label: Critical, value: critical }
          - { label: Unknown, value: unknown }
      - name: toast
        type: boolean
        label: Toast
      - name: global
        type: boolean
        label: Global

  - label: DataTable
    tagName: DataTable
    category: Data display
    snippet: |
      <DataTable
          columns={[{ property: 'name', header: 'Name' }, { property: 'age', header: 'Age' }]}
          data={[{ name: 'Alice', age: 30 }, { name: 'Bob', age: 25 }]}
        />
    props:
      - name: columns
        type: expression
        label: Columns
      - name: data
        type: expression
        label: Data
      - name: sortable
        type: boolean
        label: Sortable
      - name: resizeable
        type: boolean
        label: Resizeable
      - name: pin
        type: boolean
        label: Pin

  - label: Table
    tagName: Table
    category: Data display
    snippet: |
      <Table>
          <TableHeader>
            <TableRow>
              <TableCell scope="col">Name</TableCell>
              <TableCell scope="col">Value</TableCell>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>Alice</TableCell>
              <TableCell>42</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content

  - label: TableHeader
    tagName: TableHeader
    category: Data display
    snippet: |
      <TableHeader>
          <TableRow>
            <TableCell scope="col">Column</TableCell>
          </TableRow>
        </TableHeader>
    props:
      - name: children
        type: expression
        label: Content

  - label: TableBody
    tagName: TableBody
    category: Data display
    snippet: |
      <TableBody>
          <TableRow>
            <TableCell>Cell</TableCell>
          </TableRow>
        </TableBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: TableRow
    tagName: TableRow
    category: Data display
    snippet: |
      <TableRow>
          <TableCell>Cell</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Content

  - label: TableCell
    tagName: TableCell
    category: Data display
    snippet: <TableCell scope="col">Header</TableCell>
    props:
      - name: children
        type: expression
        label: Content
      - name: scope
        type: string
        label: Scope
        options:
          - { label: Row, value: row }
          - { label: Col, value: col }
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: List
    tagName: List
    category: Data display
    snippet: <List data={['Item one', 'Item two', 'Item three']} primaryKey={item => item} />
    props:
      - name: data
        type: expression
        label: Data
      - name: primaryKey
        type: string
        label: Primary key
      - name: secondaryKey
        type: string
        label: Secondary key
      - name: pad
        type: string
        label: Pad
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Accordion
    tagName: Accordion
    category: Data display
    snippet: |
      <Accordion>
          <AccordionPanel label="Panel 1">
            <Box pad="small"><Text>Content 1</Text></Box>
          </AccordionPanel>
          <AccordionPanel label="Panel 2">
            <Box pad="small"><Text>Content 2</Text></Box>
          </AccordionPanel>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: multiple
        type: boolean
        label: Multiple
      - name: animate
        type: boolean
        label: Animate

  - label: AccordionPanel
    tagName: AccordionPanel
    category: Data display
    snippet: |
      <AccordionPanel label="Panel">
          <Box pad="small"><Text>Panel content</Text></Box>
        </AccordionPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: label
        type: string
        label: Label

  - label: Tabs
    tagName: Tabs
    category: Data display
    snippet: |
      <Tabs>
          <Tab title="Tab 1"><Box pad="small"><Text>Content 1</Text></Box></Tab>
          <Tab title="Tab 2"><Box pad="small"><Text>Content 2</Text></Box></Tab>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: activeIndex
        type: number
        label: Active index
      - name: justify
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: Tab
    tagName: Tab
    category: Data display
    snippet: |
      <Tab title="Tab">
          <Box pad="small"><Text>Tab content</Text></Box>
        </Tab>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: disabled
        type: boolean
        label: Disabled

  - label: NameValueList
    tagName: NameValueList
    category: Data display
    snippet: |
      <NameValueList layout="column">
          <NameValuePair name="Status"><Text>Active</Text></NameValuePair>
          <NameValuePair name="Version"><Text>1.0.0</Text></NameValuePair>
        </NameValueList>
    props:
      - name: children
        type: expression
        label: Content
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Column, value: column }
          - { label: Grid, value: grid }

  - label: NameValuePair
    tagName: NameValuePair
    category: Data display
    snippet: |
      <NameValuePair name="Key">
          <Text>Value</Text>
        </NameValuePair>
    props:
      - name: children
        type: expression
        label: Content
      - name: name
        type: string
        label: Name

  - label: Pagination
    tagName: Pagination
    category: Data display
    snippet: <Pagination numberItems={100} step={10} page={1} />
    props:
      - name: numberItems
        type: number
        label: Number of items
      - name: step
        type: number
        label: Step
      - name: page
        type: number
        label: Page

  - label: Tip
    tagName: Tip
    category: Data display
    snippet: |
      <Tip content={<Text>Tooltip text</Text>}>
          <Button label="Hover me" />
        </Tip>
    props:
      - name: content
        type: expression
        label: Content
      - name: children
        type: expression
        label: Children
`;
