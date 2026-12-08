export const TREMOR_YAML = `name: Tremor
# Tremor — Tailwind-first React dashboard components: charts, KPI cards, tables
# and the inputs that drive them. Tremor styles itself entirely with Tailwind
# utility classes, so we enable the Tailwind Play CDN in the preview iframe so
# those classes resolve at runtime. The raw bundle loads from esm.sh. Roster
# verified against @tremor/react@3.18.7 source (tremorlabs/tremor-npm, commit
# 7613bff631f713616b7b2ae52fb96dbc8e3dcc97 — the gitHead npm publishes for that
# version), src/components/{chart,spark,vis,layout,text,icon,input,list}-elements.
source:
  npm: "@tremor/react"
  version: "3.18.7"

scope:
  # Charts
  - AreaChart
  - BarChart
  - LineChart
  - DonutChart
  - ScatterChart
  - FunnelChart
  - SparkAreaChart
  - SparkBarChart
  - SparkLineChart
  # Visualization primitives
  - BarList
  - CategoryBar
  - DeltaBar
  - MarkerBar
  - ProgressBar
  - ProgressCircle
  - Tracker
  # Layout
  - Card
  - Grid
  - Col
  - Flex
  - Divider
  - Accordion
  - AccordionHeader
  - AccordionBody
  - AccordionList
  - Dialog
  - DialogPanel
  # Text
  - Title
  - Subtitle
  - Text
  - Metric
  - Bold
  - Italic
  - Callout
  - Legend
  # Icons & badges
  - Badge
  - BadgeDelta
  - Icon
  # Inputs
  - Button
  - TextInput
  - NumberInput
  - Textarea
  - Switch
  - Select
  - SelectItem
  - MultiSelect
  - MultiSelectItem
  - SearchSelect
  - SearchSelectItem
  - DatePicker
  - DateRangePicker
  - Tab
  - TabGroup
  - TabList
  - TabPanel
  - TabPanels
  # Lists & tables
  - List
  - ListItem
  - Table
  - TableHead
  - TableHeaderCell
  - TableBody
  - TableRow
  - TableCell
  - TableFoot
  - TableFooterCell

scopeNamespace: Tremor

tailwind:
  render:
    enabled: true

tokens:
  colors:
    Blue: "#3B82F6"
    Cyan: "#06B6D4"
    Emerald: "#10B981"
    Amber: "#F59E0B"
    Rose: "#F43F5E"
    Violet: "#8B5CF6"
    Slate: "#64748B"

components:
  # ===== Charts =====
  - label: AreaChart
    tagName: AreaChart
    category: Charts
    description: A filled line chart for trends over a continuous index.
    docsUrl: https://www.tremor.so/docs/visualizations/area-chart
    snippet: |
      <AreaChart
          className="h-72"
          data={[
            { date: 'Jan 22', Visitors: 2890, Signups: 1400 },
            { date: 'Feb 22', Visitors: 2756, Signups: 1520 },
            { date: 'Mar 22', Visitors: 3322, Signups: 1610 },
            { date: 'Apr 22', Visitors: 3470, Signups: 1740 }
          ]}
          index="date"
          categories={['Visitors', 'Signups']}
          colors={['blue', 'cyan']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: stack
        type: boolean
        label: Stack
      - name: showLegend
        type: boolean
        label: Show Legend
      - name: showGridLines
        type: boolean
        label: Show Grid Lines
      - name: curveType
        type: string
        label: Curve Type
        options:
          - { label: Linear, value: linear }
          - { label: Natural, value: natural }
          - { label: Monotone, value: monotone }
          - { label: Step, value: step }

  - label: BarChart
    tagName: BarChart
    category: Charts
    description: A categorical bar chart with optional stacking.
    docsUrl: https://www.tremor.so/docs/visualizations/bar-chart
    snippet: |
      <BarChart
          className="h-72"
          data={[
            { name: 'Q1', Sales: 45, Returns: 8 },
            { name: 'Q2', Sales: 82, Returns: 12 },
            { name: 'Q3', Sales: 67, Returns: 9 },
            { name: 'Q4', Sales: 91, Returns: 14 }
          ]}
          index="name"
          categories={['Sales', 'Returns']}
          colors={['blue', 'rose']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: stack
        type: boolean
        label: Stack
      - name: relative
        type: boolean
        label: Relative
      - name: showLegend
        type: boolean
        label: Show Legend

  - label: LineChart
    tagName: LineChart
    category: Charts
    description: A multi-series line chart for time series and trends.
    docsUrl: https://www.tremor.so/docs/visualizations/line-chart
    snippet: |
      <LineChart
          className="h-72"
          data={[
            { month: 'Jan', Revenue: 1200, Cost: 800 },
            { month: 'Feb', Revenue: 1340, Cost: 820 },
            { month: 'Mar', Revenue: 1510, Cost: 910 },
            { month: 'Apr', Revenue: 1680, Cost: 950 }
          ]}
          index="month"
          categories={['Revenue', 'Cost']}
          colors={['emerald', 'amber']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: curveType
        type: string
        label: Curve Type
        options:
          - { label: Linear, value: linear }
          - { label: Natural, value: natural }
          - { label: Monotone, value: monotone }
          - { label: Step, value: step }
      - name: connectNulls
        type: boolean
        label: Connect Nulls
      - name: showLegend
        type: boolean
        label: Show Legend

  - label: DonutChart
    tagName: DonutChart
    category: Charts
    description: A donut (or pie) chart for part-to-whole breakdowns.
    docsUrl: https://www.tremor.so/docs/visualizations/donut-chart
    snippet: |
      <DonutChart
          className="h-44"
          data={[
            { name: 'Mobile', sales: 980 },
            { name: 'Desktop', sales: 1456 },
            { name: 'Tablet', sales: 390 }
          ]}
          category="sales"
          index="name"
          colors={['blue', 'cyan', 'violet']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: category
        type: string
        label: Category Key
      - name: index
        type: string
        label: Index Key
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Donut, value: donut }
          - { label: Pie, value: pie }
      - name: label
        type: string
        label: Center Label
      - name: showLabel
        type: boolean
        label: Show Label

  - label: ScatterChart
    tagName: ScatterChart
    category: Charts
    description: A scatter / bubble chart plotting x against y by category.
    docsUrl: https://www.tremor.so/docs/visualizations/scatter-chart
    snippet: |
      <ScatterChart
          className="h-72"
          data={[
            { region: 'North', spend: 120, revenue: 540, deals: 12 },
            { region: 'South', spend: 200, revenue: 720, deals: 18 },
            { region: 'East', spend: 90, revenue: 410, deals: 9 }
          ]}
          x="spend"
          y="revenue"
          category="region"
          size="deals"
          colors={['blue', 'emerald', 'amber']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: x
        type: string
        label: X Key
      - name: y
        type: string
        label: Y Key
      - name: category
        type: string
        label: Category Key
      - name: size
        type: string
        label: Size Key
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: showLegend
        type: boolean
        label: Show Legend

  - label: FunnelChart
    tagName: FunnelChart
    category: Charts
    description: A funnel chart for conversion stages.
    docsUrl: https://www.tremor.so/docs/visualizations/funnel-chart
    snippet: |
      <FunnelChart
          className="h-72"
          data={[
            { name: 'Visited', value: 1000 },
            { name: 'Signed up', value: 620 },
            { name: 'Activated', value: 410 },
            { name: 'Paid', value: 180 }
          ]}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: className
        type: string
        label: Class
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Base, value: base }
          - { label: Center, value: center }
      - name: calculateFrom
        type: string
        label: Calculate From
        options:
          - { label: First, value: first }
          - { label: Previous, value: previous }
      - name: evolutionGradient
        type: boolean
        label: Evolution Gradient
      - name: showArrow
        type: boolean
        label: Show Arrow

  # ===== Spark charts =====
  - label: SparkAreaChart
    tagName: SparkAreaChart
    category: Charts
    description: A compact inline area chart with no axes, for KPI cells.
    docsUrl: https://www.tremor.so/docs/visualizations/spark-chart
    snippet: |
      <SparkAreaChart
          className="h-10 w-36"
          data={[
            { day: 'Mon', Sessions: 12 },
            { day: 'Tue', Sessions: 18 },
            { day: 'Wed', Sessions: 14 },
            { day: 'Thu', Sessions: 22 }
          ]}
          index="day"
          categories={['Sessions']}
          colors={['blue']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class
      - name: curveType
        type: string
        label: Curve Type
        options:
          - { label: Linear, value: linear }
          - { label: Natural, value: natural }
          - { label: Monotone, value: monotone }
          - { label: Step, value: step }

  - label: SparkLineChart
    tagName: SparkLineChart
    category: Charts
    description: A compact inline line chart with no axes.
    docsUrl: https://www.tremor.so/docs/visualizations/spark-chart
    snippet: |
      <SparkLineChart
          className="h-10 w-36"
          data={[
            { day: 'Mon', Errors: 3 },
            { day: 'Tue', Errors: 5 },
            { day: 'Wed', Errors: 2 },
            { day: 'Thu', Errors: 4 }
          ]}
          index="day"
          categories={['Errors']}
          colors={['rose']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class

  - label: SparkBarChart
    tagName: SparkBarChart
    category: Charts
    description: A compact inline bar chart with no axes.
    docsUrl: https://www.tremor.so/docs/visualizations/spark-chart
    snippet: |
      <SparkBarChart
          className="h-10 w-36"
          data={[
            { day: 'Mon', Orders: 8 },
            { day: 'Tue', Orders: 14 },
            { day: 'Wed', Orders: 6 },
            { day: 'Thu', Orders: 11 }
          ]}
          index="day"
          categories={['Orders']}
          colors={['emerald']}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: index
        type: string
        label: Index Key
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class

  # ===== Visualization primitives =====
  - label: BarList
    tagName: BarList
    category: Visualization
    description: A ranked horizontal bar list, ideal for top-N breakdowns.
    docsUrl: https://www.tremor.so/docs/visualizations/bar-list
    snippet: |
      <BarList
          data={[
            { name: '/home', value: 1230 },
            { name: '/pricing', value: 870 },
            { name: '/docs', value: 540 },
            { name: '/blog', value: 310 }
          ]}
          color="blue"
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class
      - name: showAnimation
        type: boolean
        label: Show Animation
      - name: sortOrder
        type: string
        label: Sort Order
        options:
          - { label: Descending, value: descending }
          - { label: Ascending, value: ascending }
          - { label: None, value: none }

  - label: CategoryBar
    tagName: CategoryBar
    category: Visualization
    description: A segmented bar showing proportional ranges with a marker.
    docsUrl: https://www.tremor.so/docs/visualizations/category-bar
    snippet: |
      <CategoryBar
          values={[40, 30, 20, 10]}
          colors={['emerald', 'amber', 'rose', 'slate']}
          markerValue={62}
        />
    props:
      - name: values
        type: expression
        label: Values
      - name: colors
        type: expression
        label: Colors
      - name: markerValue
        type: number
        label: Marker Value
      - name: className
        type: string
        label: Class
      - name: showLabels
        type: boolean
        label: Show Labels
      - name: showAnimation
        type: boolean
        label: Show Animation

  - label: DeltaBar
    tagName: DeltaBar
    category: Visualization
    description: A diverging bar showing a positive or negative delta from center.
    docsUrl: https://www.tremor.so/docs/visualizations/delta-bar
    snippet: <DeltaBar value={42} isIncreasePositive={true} />
    props:
      - name: value
        type: number
        label: Value
      - name: isIncreasePositive
        type: boolean
        label: Increase Is Positive
      - name: tooltip
        type: string
        label: Tooltip
      - name: showAnimation
        type: boolean
        label: Show Animation
      - name: className
        type: string
        label: Class

  - label: MarkerBar
    tagName: MarkerBar
    category: Visualization
    description: A bar with a positioned marker and an optional highlighted range.
    docsUrl: https://www.tremor.so/docs/visualizations/marker-bar
    snippet: <MarkerBar value={72} minValue={40} maxValue={90} color="blue" />
    props:
      - name: value
        type: number
        label: Value
      - name: minValue
        type: number
        label: Min Value
      - name: maxValue
        type: number
        label: Max Value
      - name: color
        type: string
        label: Color
      - name: markerTooltip
        type: string
        label: Marker Tooltip
      - name: rangeTooltip
        type: string
        label: Range Tooltip
      - name: showAnimation
        type: boolean
        label: Show Animation

  - label: ProgressBar
    tagName: ProgressBar
    category: Visualization
    description: A linear progress indicator.
    docsUrl: https://www.tremor.so/docs/visualizations/progress-bar
    snippet: <ProgressBar value={62} color="blue" />
    props:
      - name: value
        type: number
        label: Value
      - name: color
        type: string
        label: Color
      - name: label
        type: string
        label: Label
      - name: tooltip
        type: string
        label: Tooltip
      - name: showAnimation
        type: boolean
        label: Show Animation
      - name: className
        type: string
        label: Class

  - label: ProgressCircle
    tagName: ProgressCircle
    category: Visualization
    description: A circular progress indicator with optional center content.
    docsUrl: https://www.tremor.so/docs/visualizations/progress-circle
    snippet: |
      <ProgressCircle value={72} color="blue" radius={40} strokeWidth={8}>
          <Text>72%</Text>
        </ProgressCircle>
    props:
      - name: value
        type: number
        label: Value
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: radius
        type: number
        label: Radius
      - name: strokeWidth
        type: number
        label: Stroke Width
      - name: tooltip
        type: string
        label: Tooltip
      - name: children
        type: expression
        label: Center Content

  - label: Tracker
    tagName: Tracker
    category: Visualization
    description: A status / uptime tracker of colored blocks.
    docsUrl: https://www.tremor.so/docs/visualizations/tracker
    snippet: |
      <Tracker
          data={[
            { color: 'emerald', tooltip: 'Operational' },
            { color: 'emerald', tooltip: 'Operational' },
            { color: 'amber', tooltip: 'Degraded' },
            { color: 'emerald', tooltip: 'Operational' },
            { color: 'rose', tooltip: 'Downtime' }
          ]}
        />
    props:
      - name: data
        type: expression
        label: Data
      - name: className
        type: string
        label: Class

  # ===== Layout =====
  - label: Card
    tagName: Card
    category: Layout
    description: A bordered, padded container — the base of most KPI panels.
    docsUrl: https://www.tremor.so/docs/layout/card
    snippet: |
      <Card className="max-w-sm">
          <Text>Total revenue</Text>
          <Metric>$ 34,743</Metric>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class
      - name: decoration
        type: string
        label: Decoration
        options:
          - { label: None, value: '' }
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: decorationColor
        type: string
        label: Decoration Color

  - label: Grid
    tagName: Grid
    category: Layout
    description: A responsive CSS grid container.
    docsUrl: https://www.tremor.so/docs/layout/grid
    snippet: |
      <Grid numItems={3} className="gap-4">
          <Card>One</Card>
          <Card>Two</Card>
          <Card>Three</Card>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: numItems
        type: number
        label: Columns
      - name: numItemsSm
        type: number
        label: Columns (sm)
      - name: numItemsLg
        type: number
        label: Columns (lg)
      - name: className
        type: string
        label: Class

  - label: Col
    tagName: Col
    category: Layout
    description: A grid cell that can span multiple columns.
    docsUrl: https://www.tremor.so/docs/layout/grid
    snippet: |
      <Col numColSpan={2}>
          <Card>Wide cell</Card>
        </Col>
    props:
      - name: children
        type: expression
        label: Content
      - name: numColSpan
        type: number
        label: Column Span
      - name: numColSpanLg
        type: number
        label: Column Span (lg)
      - name: className
        type: string
        label: Class

  - label: Flex
    tagName: Flex
    category: Layout
    description: A flexbox container with alignment shortcuts.
    docsUrl: https://www.tremor.so/docs/layout/flex
    snippet: |
      <Flex justifyContent="between" alignItems="center">
          <Text>Visitors</Text>
          <Metric>12,043</Metric>
        </Flex>
    props:
      - name: children
        type: expression
        label: Content
      - name: flexDirection
        type: string
        label: Direction
        options:
          - { label: Row, value: row }
          - { label: Column, value: col }
          - { label: Row reverse, value: row-reverse }
          - { label: Column reverse, value: col-reverse }
      - name: justifyContent
        type: string
        label: Justify
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Between, value: between }
          - { label: Around, value: around }
          - { label: Evenly, value: evenly }
      - name: alignItems
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Baseline, value: baseline }
          - { label: Stretch, value: stretch }
      - name: className
        type: string
        label: Class

  - label: Divider
    tagName: Divider
    category: Layout
    description: A horizontal rule with optional centered label.
    docsUrl: https://www.tremor.so/docs/layout/divider
    snippet: <Divider>Section</Divider>
    props:
      - name: children
        type: expression
        label: Label
      - name: className
        type: string
        label: Class

  - label: Accordion
    tagName: Accordion
    category: Layout
    description: A single expandable section composed of header and body.
    docsUrl: https://www.tremor.so/docs/layout/accordion
    snippet: |
      <Accordion>
          <AccordionHeader>Details</AccordionHeader>
          <AccordionBody>Expanded content goes here.</AccordionBody>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultOpen
        type: boolean
        label: Default Open
      - name: className
        type: string
        label: Class

  - label: AccordionHeader
    tagName: AccordionHeader
    category: Layout
    description: The clickable header row of an Accordion.
    docsUrl: https://www.tremor.so/docs/layout/accordion
    snippet: <AccordionHeader>Details</AccordionHeader>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: AccordionBody
    tagName: AccordionBody
    category: Layout
    description: The collapsible body of an Accordion.
    docsUrl: https://www.tremor.so/docs/layout/accordion
    snippet: <AccordionBody>Expanded content.</AccordionBody>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: AccordionList
    tagName: AccordionList
    category: Layout
    description: A vertical stack of Accordions sharing one border.
    docsUrl: https://www.tremor.so/docs/layout/accordion
    snippet: |
      <AccordionList>
          <Accordion>
            <AccordionHeader>First</AccordionHeader>
            <AccordionBody>First body.</AccordionBody>
          </Accordion>
          <Accordion>
            <AccordionHeader>Second</AccordionHeader>
            <AccordionBody>Second body.</AccordionBody>
          </Accordion>
        </AccordionList>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: Dialog
    tagName: Dialog
    category: Layout
    description: A modal dialog overlay. Pairs with DialogPanel for the body.
    docsUrl: https://www.tremor.so/docs/layout/dialog
    snippet: |
      <Dialog open={true} onClose={() => {}}>
          <DialogPanel>
            <Title>Confirm action</Title>
            <Text className="mt-2">Are you sure you want to continue?</Text>
            <Button className="mt-4">Confirm</Button>
          </DialogPanel>
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: static
        type: boolean
        label: Static
      - name: className
        type: string
        label: Class

  - label: DialogPanel
    tagName: DialogPanel
    category: Layout
    description: The styled content panel rendered inside a Dialog.
    docsUrl: https://www.tremor.so/docs/layout/dialog
    snippet: |
      <DialogPanel>
          <Title>Panel title</Title>
          <Text className="mt-2">Panel body content.</Text>
        </DialogPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  # ===== Text =====
  - label: Title
    tagName: Title
    category: Text
    description: A prominent heading.
    docsUrl: https://www.tremor.so/docs/text/title
    snippet: <Title>Dashboard</Title>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class

  - label: Subtitle
    tagName: Subtitle
    category: Text
    description: A secondary heading beneath a Title.
    docsUrl: https://www.tremor.so/docs/text/subtitle
    snippet: <Subtitle>Last 30 days</Subtitle>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class

  - label: Text
    tagName: Text
    category: Text
    description: Body text.
    docsUrl: https://www.tremor.so/docs/text/text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class

  - label: Metric
    tagName: Metric
    category: Text
    description: A large KPI number.
    docsUrl: https://www.tremor.so/docs/text/metric
    snippet: <Metric>$ 34,743</Metric>
    props:
      - name: children
        type: expression
        label: Value
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class

  - label: Bold
    tagName: Bold
    category: Text
    description: Inline bold text.
    docsUrl: https://www.tremor.so/docs/text/bold
    snippet: <Bold>important</Bold>
    props:
      - name: children
        type: expression
        label: Text

  - label: Italic
    tagName: Italic
    category: Text
    description: Inline italic text.
    docsUrl: https://www.tremor.so/docs/text/italic
    snippet: <Italic>emphasis</Italic>
    props:
      - name: children
        type: expression
        label: Text

  - label: Callout
    tagName: Callout
    category: Text
    description: A highlighted note box with a title.
    docsUrl: https://www.tremor.so/docs/text/callout
    snippet: <Callout title="Heads up" color="blue">Something to note.</Callout>
    props:
      - name: title
        type: string
        label: Title
      - name: color
        type: string
        label: Color
      - name: children
        type: expression
        label: Content
      - name: icon
        type: expression
        label: Icon
      - name: className
        type: string
        label: Class

  - label: Legend
    tagName: Legend
    category: Text
    description: A standalone color legend for charts.
    docsUrl: https://www.tremor.so/docs/text/legend
    snippet: |
      <Legend
          categories={['Visitors', 'Signups']}
          colors={['blue', 'cyan']}
        />
    props:
      - name: categories
        type: expression
        label: Categories
      - name: colors
        type: expression
        label: Colors
      - name: className
        type: string
        label: Class

  # ===== Icons & badges =====
  - label: Badge
    tagName: Badge
    category: Icons & Badges
    description: A small colored label.
    docsUrl: https://www.tremor.so/docs/icon-elements/badge
    snippet: <Badge color="blue">Active</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: icon
        type: expression
        label: Icon

  - label: BadgeDelta
    tagName: BadgeDelta
    category: Icons & Badges
    description: A badge with a trend arrow indicating an increase or decrease.
    docsUrl: https://www.tremor.so/docs/icon-elements/badge-delta
    snippet: <BadgeDelta deltaType="moderateIncrease">+12.3%</BadgeDelta>
    props:
      - name: children
        type: expression
        label: Label
      - name: deltaType
        type: string
        label: Delta Type
        options:
          - { label: Increase, value: increase }
          - { label: Moderate increase, value: moderateIncrease }
          - { label: Unchanged, value: unchanged }
          - { label: Moderate decrease, value: moderateDecrease }
          - { label: Decrease, value: decrease }
      - name: isIncreasePositive
        type: boolean
        label: Increase Is Positive
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: tooltip
        type: string
        label: Tooltip

  - label: Icon
    tagName: Icon
    category: Icons & Badges
    description: A styled icon wrapper with variant, size and color.
    docsUrl: https://www.tremor.so/docs/icon-elements/icon
    snippet: <Icon icon={() => <span>★</span>} variant="solid" color="blue" size="lg" />
    props:
      - name: icon
        type: expression
        label: Icon
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Simple, value: simple }
          - { label: Light, value: light }
          - { label: Shadow, value: shadow }
          - { label: Solid, value: solid }
          - { label: Outlined, value: outlined }
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: color
        type: string
        label: Color
      - name: tooltip
        type: string
        label: Tooltip

  # ===== Inputs =====
  - label: Button
    tagName: Button
    category: Inputs
    description: A clickable button with variants, colors and sizes.
    docsUrl: https://www.tremor.so/docs/inputs/button
    snippet: <Button>Save changes</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Light, value: light }
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: icon
        type: expression
        label: Icon

  - label: TextInput
    tagName: TextInput
    category: Inputs
    description: A single-line text input.
    docsUrl: https://www.tremor.so/docs/inputs/text-input
    snippet: <TextInput placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Password, value: password }
          - { label: Email, value: email }
          - { label: URL, value: url }
      - name: defaultValue
        type: string
        label: Default Value
      - name: error
        type: boolean
        label: Error
      - name: errorMessage
        type: string
        label: Error Message
      - name: disabled
        type: boolean
        label: Disabled

  - label: NumberInput
    tagName: NumberInput
    category: Inputs
    description: A numeric input with stepper controls.
    docsUrl: https://www.tremor.so/docs/inputs/number-input
    snippet: <NumberInput placeholder="0" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: number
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
      - name: enableStepper
        type: boolean
        label: Enable Stepper
      - name: error
        type: boolean
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Inputs
    description: A multi-line text input.
    docsUrl: https://www.tremor.so/docs/inputs/textarea
    snippet: <Textarea placeholder="Write a note" rows={4} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: rows
        type: number
        label: Rows
      - name: error
        type: boolean
        label: Error
      - name: errorMessage
        type: string
        label: Error Message
      - name: disabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Inputs
    description: A toggle switch.
    docsUrl: https://www.tremor.so/docs/inputs/switch
    snippet: <Switch />
    props:
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: color
        type: string
        label: Color
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name

  - label: Select
    tagName: Select
    category: Inputs
    description: A dropdown select. Children are SelectItem entries.
    docsUrl: https://www.tremor.so/docs/inputs/select
    snippet: |
      <Select placeholder="Pick an option">
          <SelectItem value="a">Option A</SelectItem>
          <SelectItem value="b">Option B</SelectItem>
          <SelectItem value="c">Option C</SelectItem>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: enableClear
        type: boolean
        label: Enable Clear
      - name: disabled
        type: boolean
        label: Disabled

  - label: SelectItem
    tagName: SelectItem
    category: Inputs
    description: A single option inside a Select.
    docsUrl: https://www.tremor.so/docs/inputs/select
    snippet: <SelectItem value="a">Option A</SelectItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Label
      - name: icon
        type: expression
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: MultiSelect
    tagName: MultiSelect
    category: Inputs
    description: A select that allows choosing multiple options.
    docsUrl: https://www.tremor.so/docs/inputs/multiselect
    snippet: |
      <MultiSelect placeholder="Pick options">
          <MultiSelectItem value="a">Option A</MultiSelectItem>
          <MultiSelectItem value="b">Option B</MultiSelectItem>
          <MultiSelectItem value="c">Option C</MultiSelectItem>
        </MultiSelect>
    props:
      - name: children
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: expression
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: MultiSelectItem
    tagName: MultiSelectItem
    category: Inputs
    description: A single option inside a MultiSelect.
    docsUrl: https://www.tremor.so/docs/inputs/multiselect
    snippet: <MultiSelectItem value="a">Option A</MultiSelectItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Label

  - label: SearchSelect
    tagName: SearchSelect
    category: Inputs
    description: A select with a searchable input filter.
    docsUrl: https://www.tremor.so/docs/inputs/searchselect
    snippet: |
      <SearchSelect placeholder="Search options">
          <SearchSelectItem value="a">Option A</SearchSelectItem>
          <SearchSelectItem value="b">Option B</SearchSelectItem>
          <SearchSelectItem value="c">Option C</SearchSelectItem>
        </SearchSelect>
    props:
      - name: children
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: defaultValue
        type: string
        label: Default Value
      - name: enableClear
        type: boolean
        label: Enable Clear
      - name: disabled
        type: boolean
        label: Disabled

  - label: SearchSelectItem
    tagName: SearchSelectItem
    category: Inputs
    description: A single option inside a SearchSelect.
    docsUrl: https://www.tremor.so/docs/inputs/searchselect
    snippet: <SearchSelectItem value="a">Option A</SearchSelectItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Label
      - name: icon
        type: expression
        label: Icon

  - label: DatePicker
    tagName: DatePicker
    category: Inputs
    description: A single-date calendar picker.
    docsUrl: https://www.tremor.so/docs/inputs/date-picker
    snippet: <DatePicker placeholder="Select date" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: enableClear
        type: boolean
        label: Enable Clear
      - name: enableYearNavigation
        type: boolean
        label: Year Navigation
      - name: weekStartsOn
        type: number
        label: Week Starts On
      - name: disabled
        type: boolean
        label: Disabled

  - label: DateRangePicker
    tagName: DateRangePicker
    category: Inputs
    description: A from / to date range picker with preset shortcuts.
    docsUrl: https://www.tremor.so/docs/inputs/date-range-picker
    snippet: <DateRangePicker placeholder="Select range" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: enableClear
        type: boolean
        label: Enable Clear
      - name: enableSelect
        type: boolean
        label: Enable Select
      - name: enableYearNavigation
        type: boolean
        label: Year Navigation
      - name: disabled
        type: boolean
        label: Disabled

  - label: TabGroup
    tagName: TabGroup
    category: Inputs
    description: The root that ties a TabList to its TabPanels.
    docsUrl: https://www.tremor.so/docs/inputs/tabs
    snippet: |
      <TabGroup>
          <TabList>
            <Tab>Overview</Tab>
            <Tab>Detail</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>Overview content</TabPanel>
            <TabPanel>Detail content</TabPanel>
          </TabPanels>
        </TabGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultIndex
        type: number
        label: Default Index
      - name: className
        type: string
        label: Class

  - label: TabList
    tagName: TabList
    category: Inputs
    description: The row of tab triggers.
    docsUrl: https://www.tremor.so/docs/inputs/tabs
    snippet: |
      <TabList>
          <Tab>Overview</Tab>
          <Tab>Detail</Tab>
        </TabList>
    props:
      - name: children
        type: expression
        label: Tabs
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Line, value: line }
          - { label: Solid, value: solid }
      - name: color
        type: string
        label: Color
      - name: className
        type: string
        label: Class

  - label: Tab
    tagName: Tab
    category: Inputs
    description: A single tab trigger.
    docsUrl: https://www.tremor.so/docs/inputs/tabs
    snippet: <Tab>Overview</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: icon
        type: expression
        label: Icon
      - name: disabled
        type: boolean
        label: Disabled

  - label: TabPanels
    tagName: TabPanels
    category: Inputs
    description: The container holding each tab's panel.
    docsUrl: https://www.tremor.so/docs/inputs/tabs
    snippet: |
      <TabPanels>
          <TabPanel>Overview content</TabPanel>
          <TabPanel>Detail content</TabPanel>
        </TabPanels>
    props:
      - name: children
        type: expression
        label: Panels

  - label: TabPanel
    tagName: TabPanel
    category: Inputs
    description: The content shown for one tab.
    docsUrl: https://www.tremor.so/docs/inputs/tabs
    snippet: <TabPanel>Panel content</TabPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  # ===== Lists & tables =====
  - label: List
    tagName: List
    category: Lists & Tables
    description: A simple vertical list of ListItem rows.
    docsUrl: https://www.tremor.so/docs/list/list
    snippet: |
      <List>
          <ListItem>
            <span>Alpha</span>
            <span>42</span>
          </ListItem>
          <ListItem>
            <span>Beta</span>
            <span>17</span>
          </ListItem>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: className
        type: string
        label: Class

  - label: ListItem
    tagName: ListItem
    category: Lists & Tables
    description: A single row inside a List, with space-between layout.
    docsUrl: https://www.tremor.so/docs/list/list
    snippet: |
      <ListItem>
          <span>Label</span>
          <span>Value</span>
        </ListItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: Table
    tagName: Table
    category: Lists & Tables
    description: A data table. Compose with Table* part components.
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: |
      <Table>
          <TableHead>
            <TableRow>
              <TableHeaderCell>Name</TableHeaderCell>
              <TableHeaderCell>Sales</TableHeaderCell>
            </TableRow>
          </TableHead>
          <TableBody>
            <TableRow>
              <TableCell>Alpha</TableCell>
              <TableCell>$ 1,200</TableCell>
            </TableRow>
            <TableRow>
              <TableCell>Beta</TableCell>
              <TableCell>$ 980</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableHead
    tagName: TableHead
    category: Lists & Tables
    description: The table header section (thead).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: |
      <TableHead>
          <TableRow>
            <TableHeaderCell>Name</TableHeaderCell>
          </TableRow>
        </TableHead>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableHeaderCell
    tagName: TableHeaderCell
    category: Lists & Tables
    description: A header cell (th).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: <TableHeaderCell>Name</TableHeaderCell>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableBody
    tagName: TableBody
    category: Lists & Tables
    description: The table body section (tbody).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: |
      <TableBody>
          <TableRow>
            <TableCell>Alpha</TableCell>
          </TableRow>
        </TableBody>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableRow
    tagName: TableRow
    category: Lists & Tables
    description: A table row (tr).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: |
      <TableRow>
          <TableCell>Alpha</TableCell>
          <TableCell>$ 1,200</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableCell
    tagName: TableCell
    category: Lists & Tables
    description: A body cell (td).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: <TableCell>$ 1,200</TableCell>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableFoot
    tagName: TableFoot
    category: Lists & Tables
    description: The table footer section (tfoot).
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: |
      <TableFoot>
          <TableRow>
            <TableFooterCell>Total</TableFooterCell>
          </TableRow>
        </TableFoot>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class

  - label: TableFooterCell
    tagName: TableFooterCell
    category: Lists & Tables
    description: A footer cell.
    docsUrl: https://www.tremor.so/docs/list/table
    snippet: <TableFooterCell>Total</TableFooterCell>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: Class
`;
