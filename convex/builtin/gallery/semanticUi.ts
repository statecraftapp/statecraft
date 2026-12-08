export const SEMANTIC_UI_YAML = `name: Semantic UI React
# Semantic UI React — React bindings for the Semantic UI design language.
# Global CSS ships separately.
source:
  npm: "semantic-ui-react"
  version: "2.1.5"

scope:
  - Button
  - Input
  - TextArea
  - Dropdown
  - Select
  - Checkbox
  - Radio
  - Form
  - Card
  - Label
  - Message
  - Segment
  - Header
  - Icon
  - Divider
  - Grid
  - List
  - Tab
  - Table
  - Menu
  - Container
  - Image
  - Breadcrumb
  - Comment
  - Feed
  - Item
  - Statistic
  - Loader
  - Dimmer
  - Flag
  - Rail
  - Reveal
  - Step
  - Rating
  - Progress
  - Placeholder
  - Accordion
  - Modal
  - Popup
  - Sticky

scopeNamespace: Semantic

stylesheets:
  - "https://cdn.jsdelivr.net/npm/semantic-ui-css@2.5.0/semantic.min.css"

tokens:
  colors:
    Red: "#db2828"
    Orange: "#f2711c"
    Yellow: "#fbbd08"
    Olive: "#b5cc18"
    Green: "#21ba45"
    Teal: "#00b5ad"
    Blue: "#2185d0"
    Violet: "#6435c9"
    Purple: "#a333c8"

components:
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button primary>Button</Button>
    props:
      - name: children
        type: expression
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
        options:
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Yellow, value: yellow }
          - { label: Green, value: green }
          - { label: Blue, value: blue }
          - { label: Violet, value: violet }
          - { label: Purple, value: purple }
          - { label: Teal, value: teal }
          - { label: Grey, value: grey }
          - { label: Black, value: black }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }
          - { label: Large, value: large }
          - { label: Huge, value: huge }
      - name: basic
        type: boolean
        label: Basic
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: icon
        type: boolean
        label: Icon

  - label: Button.Group
    tagName: Button.Group
    category: Buttons
    snippet: |
      <Button.Group>
          <Button>One</Button>
          <Button.Or />
          <Button>Two</Button>
        </Button.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: vertical
        type: boolean
        label: Vertical

  - label: Button.Or
    tagName: Button.Or
    category: Buttons
    snippet: <Button.Or />

  - label: Input
    tagName: Input
    category: Inputs
    snippet: <Input placeholder="Enter value" />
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
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }
          - { label: Huge, value: huge }
      - name: icon
        type: string
        label: Icon
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: error
        type: boolean
        label: Error
      - name: fluid
        type: boolean
        label: Fluid
      - name: focus
        type: boolean
        label: Focus

  - label: TextArea
    tagName: TextArea
    category: Inputs
    snippet: <TextArea placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: rows
        type: number
        label: Rows
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Inputs
    snippet: <Checkbox label="Accept" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: toggle
        type: boolean
        label: Toggle
      - name: slider
        type: boolean
        label: Slider
      - name: radio
        type: boolean
        label: Radio
      - name: disabled
        type: boolean
        label: Disabled

  - label: Dropdown
    tagName: Dropdown
    category: Inputs
    snippet: |
      <Dropdown
          placeholder="Select"
          selection
          options={[{ key: 'a', text: 'A', value: 'a' }, { key: 'b', text: 'B', value: 'b' }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: selection
        type: boolean
        label: Selection
      - name: multiple
        type: boolean
        label: Multiple
      - name: search
        type: boolean
        label: Search
      - name: fluid
        type: boolean
        label: Fluid
      - name: disabled
        type: boolean
        label: Disabled
      - name: loading
        type: boolean
        label: Loading

  - label: Select
    tagName: Select
    category: Inputs
    snippet: |
      <Select
          placeholder="Select"
          options={[{ key: 'a', text: 'A', value: 'a' }, { key: 'b', text: 'B', value: 'b' }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: fluid
        type: boolean
        label: Fluid
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Inputs
    snippet: <Radio label="Option" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: name
        type: string
        label: Name
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form
    tagName: Form
    category: Inputs
    snippet: |
      <Form>
          <Form.Field>
            <Form.Input label="Name" placeholder="Your name" />
          </Form.Field>
        </Form>
    props:
      - name: children
        type: expression
        label: Children
      - name: loading
        type: boolean
        label: Loading
      - name: success
        type: boolean
        label: Success
      - name: error
        type: boolean
        label: Error
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Form.Field
    tagName: Form.Field
    category: Inputs
    snippet: |
      <Form.Field>
          <label>Name</label>
          <input placeholder="Your name" />
        </Form.Field>
    props:
      - name: children
        type: expression
        label: Children
      - name: required
        type: boolean
        label: Required
      - name: inline
        type: boolean
        label: Inline
      - name: error
        type: boolean
        label: Error
      - name: width
        type: number
        label: Width

  - label: Form.Input
    tagName: Form.Input
    category: Inputs
    snippet: <Form.Input label="Name" placeholder="Your name" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder
      - name: error
        type: boolean
        label: Error
      - name: required
        type: boolean
        label: Required

  - label: Form.TextArea
    tagName: Form.TextArea
    category: Inputs
    snippet: <Form.TextArea label="Bio" placeholder="Tell us about yourself" />
    props:
      - name: label
        type: string
        label: Label
      - name: placeholder
        type: string
        label: Placeholder

  - label: Form.Select
    tagName: Form.Select
    category: Inputs
    snippet: |
      <Form.Select
          label="Choice"
          options={[{ key: 'a', text: 'A', value: 'a' }]}
        />
    props:
      - name: label
        type: string
        label: Label
      - name: options
        type: expression
        label: Options

  - label: Form.Checkbox
    tagName: Form.Checkbox
    category: Inputs
    snippet: <Form.Checkbox label="I agree" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked

  - label: Form.Group
    tagName: Form.Group
    category: Inputs
    snippet: |
      <Form.Group>
          <Form.Input label="First name" placeholder="First name" />
          <Form.Input label="Last name" placeholder="Last name" />
        </Form.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: widths
        type: string
        label: Widths
        options:
          - { label: Equal, value: equal }
      - name: inline
        type: boolean
        label: Inline

  - label: Form.Button
    tagName: Form.Button
    category: Inputs
    snippet: <Form.Button primary>Submit</Form.Button>
    props:
      - name: children
        type: expression
        label: Children
      - name: primary
        type: boolean
        label: Primary

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Collections
    snippet: |
      <Breadcrumb>
          <Breadcrumb.Section link>Home</Breadcrumb.Section>
          <Breadcrumb.Divider />
          <Breadcrumb.Section active>Current</Breadcrumb.Section>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Breadcrumb.Section
    tagName: Breadcrumb.Section
    category: Collections
    snippet: <Breadcrumb.Section active>Current</Breadcrumb.Section>
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: link
        type: boolean
        label: Link

  - label: Breadcrumb.Divider
    tagName: Breadcrumb.Divider
    category: Collections
    snippet: <Breadcrumb.Divider />
    props:
      - name: icon
        type: string
        label: Icon

  - label: Grid
    tagName: Grid
    category: Collections
    snippet: |
      <Grid columns={2}>
          <Grid.Row>
            <Grid.Column>Col 1</Grid.Column>
            <Grid.Column>Col 2</Grid.Column>
          </Grid.Row>
        </Grid>
    props:
      - name: children
        type: expression
        label: Children
      - name: columns
        type: string
        label: Columns
        options:
          - { label: One, value: one }
          - { label: Two, value: two }
          - { label: Three, value: three }
          - { label: Four, value: four }
      - name: divided
        type: boolean
        label: Divided
      - name: celled
        type: boolean
        label: Celled
      - name: stackable
        type: boolean
        label: Stackable

  - label: Grid.Row
    tagName: Grid.Row
    category: Collections
    snippet: |
      <Grid.Row>
          <Grid.Column>Content</Grid.Column>
        </Grid.Row>
    props:
      - name: children
        type: expression
        label: Children
      - name: columns
        type: number
        label: Columns

  - label: Grid.Column
    tagName: Grid.Column
    category: Collections
    snippet: <Grid.Column>Content</Grid.Column>
    props:
      - name: children
        type: expression
        label: Children
      - name: width
        type: number
        label: Width
      - name: floated
        type: string
        label: Floated
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Menu
    tagName: Menu
    category: Collections
    snippet: |
      <Menu tabular>
          <Menu.Item name="home" active />
          <Menu.Item name="about" />
        </Menu>
    props:
      - name: children
        type: expression
        label: Items
      - name: pointing
        type: boolean
        label: Pointing
      - name: secondary
        type: boolean
        label: Secondary
      - name: vertical
        type: boolean
        label: Vertical
      - name: tabular
        type: boolean
        label: Tabular
      - name: inverted
        type: boolean
        label: Inverted
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Menu.Item
    tagName: Menu.Item
    category: Collections
    snippet: <Menu.Item name="home" active />
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: name
        type: string
        label: Name
      - name: link
        type: boolean
        label: Link
      - name: header
        type: boolean
        label: Header

  - label: Menu.Menu
    tagName: Menu.Menu
    category: Collections
    snippet: |
      <Menu.Menu position="right">
          <Menu.Item name="help" />
        </Menu.Menu>
    props:
      - name: children
        type: expression
        label: Children
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Table
    tagName: Table
    category: Collections
    snippet: |
      <Table celled>
          <Table.Header>
            <Table.Row>
              <Table.HeaderCell>Name</Table.HeaderCell>
              <Table.HeaderCell>Age</Table.HeaderCell>
            </Table.Row>
          </Table.Header>
          <Table.Body>
            <Table.Row>
              <Table.Cell>Alice</Table.Cell>
              <Table.Cell>30</Table.Cell>
            </Table.Row>
          </Table.Body>
        </Table>
    props:
      - name: children
        type: expression
        label: Children
      - name: celled
        type: boolean
        label: Celled
      - name: striped
        type: boolean
        label: Striped
      - name: selectable
        type: boolean
        label: Selectable
      - name: basic
        type: boolean
        label: Basic
      - name: compact
        type: boolean
        label: Compact
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Table.Header
    tagName: Table.Header
    category: Collections
    snippet: |
      <Table.Header>
          <Table.Row>
            <Table.HeaderCell>Name</Table.HeaderCell>
          </Table.Row>
        </Table.Header>
    props:
      - name: children
        type: expression
        label: Children

  - label: Table.Body
    tagName: Table.Body
    category: Collections
    snippet: |
      <Table.Body>
          <Table.Row>
            <Table.Cell>Alice</Table.Cell>
          </Table.Row>
        </Table.Body>
    props:
      - name: children
        type: expression
        label: Children

  - label: Table.Row
    tagName: Table.Row
    category: Collections
    snippet: |
      <Table.Row>
          <Table.Cell>Cell</Table.Cell>
        </Table.Row>
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: positive
        type: boolean
        label: Positive
      - name: negative
        type: boolean
        label: Negative

  - label: Table.Cell
    tagName: Table.Cell
    category: Collections
    snippet: <Table.Cell>Content</Table.Cell>
    props:
      - name: children
        type: expression
        label: Children
      - name: textAlign
        type: string
        label: Text Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }
      - name: collapsing
        type: boolean
        label: Collapsing

  - label: Table.HeaderCell
    tagName: Table.HeaderCell
    category: Collections
    snippet: <Table.HeaderCell>Header</Table.HeaderCell>
    props:
      - name: children
        type: expression
        label: Children
      - name: sorted
        type: string
        label: Sorted
        options:
          - { label: Ascending, value: ascending }
          - { label: Descending, value: descending }

  - label: Card
    tagName: Card
    category: Views
    snippet: |
      <Card>
          <Card.Content>
            <Card.Header>Title</Card.Header>
            <Card.Meta>Meta</Card.Meta>
            <Card.Description>Description</Card.Description>
          </Card.Content>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: fluid
        type: boolean
        label: Fluid
      - name: link
        type: boolean
        label: Link
      - name: centered
        type: boolean
        label: Centered
      - name: color
        type: string
        label: Color
      - name: raised
        type: boolean
        label: Raised

  - label: Card.Group
    tagName: Card.Group
    category: Views
    snippet: |
      <Card.Group>
          <Card>
            <Card.Content>
              <Card.Header>Card One</Card.Header>
            </Card.Content>
          </Card>
          <Card>
            <Card.Content>
              <Card.Header>Card Two</Card.Header>
            </Card.Content>
          </Card>
        </Card.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: itemsPerRow
        type: number
        label: Items Per Row
      - name: stackable
        type: boolean
        label: Stackable

  - label: Card.Content
    tagName: Card.Content
    category: Views
    snippet: |
      <Card.Content>
          <Card.Header>Title</Card.Header>
        </Card.Content>
    props:
      - name: children
        type: expression
        label: Children
      - name: extra
        type: boolean
        label: Extra

  - label: Card.Header
    tagName: Card.Header
    category: Views
    snippet: <Card.Header>Title</Card.Header>
    props:
      - name: children
        type: expression
        label: Children

  - label: Card.Meta
    tagName: Card.Meta
    category: Views
    snippet: <Card.Meta>Meta info</Card.Meta>
    props:
      - name: children
        type: expression
        label: Children

  - label: Card.Description
    tagName: Card.Description
    category: Views
    snippet: <Card.Description>Some description text.</Card.Description>
    props:
      - name: children
        type: expression
        label: Children

  - label: Comment.Group
    tagName: Comment.Group
    category: Views
    snippet: |
      <Comment.Group>
          <Comment>
            <Comment.Content>
              <Comment.Author>Alice</Comment.Author>
              <Comment.Text>Great post!</Comment.Text>
            </Comment.Content>
          </Comment>
        </Comment.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: minimal
        type: boolean
        label: Minimal

  - label: Comment
    tagName: Comment
    category: Views
    snippet: <Comment>Comment content</Comment>
    props:
      - name: children
        type: expression
        label: Children

  - label: Feed
    tagName: Feed
    category: Views
    snippet: |
      <Feed>
          <Feed.Event>
            <Feed.Content>
              <Feed.Summary>Alice posted an update.</Feed.Summary>
            </Feed.Content>
          </Feed.Event>
        </Feed>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Feed.Event
    tagName: Feed.Event
    category: Views
    snippet: <Feed.Event>Event content</Feed.Event>
    props:
      - name: children
        type: expression
        label: Children

  - label: Item.Group
    tagName: Item.Group
    category: Views
    snippet: |
      <Item.Group>
          <Item>
            <Item.Content>
              <Item.Header>Item Title</Item.Header>
              <Item.Description>Description here.</Item.Description>
            </Item.Content>
          </Item>
        </Item.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: divided
        type: boolean
        label: Divided
      - name: relaxed
        type: boolean
        label: Relaxed

  - label: Item
    tagName: Item
    category: Views
    snippet: <Item>Item content</Item>
    props:
      - name: children
        type: expression
        label: Children

  - label: Statistic
    tagName: Statistic
    category: Views
    snippet: <Statistic value="42" label="Followers" />
    props:
      - name: children
        type: expression
        label: Children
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
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }
          - { label: Huge, value: huge }
      - name: color
        type: string
        label: Color

  - label: Statistic.Group
    tagName: Statistic.Group
    category: Views
    snippet: |
      <Statistic.Group>
          <Statistic value="22" label="Forks" />
          <Statistic value="41" label="Stars" />
        </Statistic.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: widths
        type: number
        label: Widths

  - label: Header
    tagName: Header
    category: Elements
    snippet: <Header as="h2">Heading</Header>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
        options:
          - { label: H1, value: h1 }
          - { label: H2, value: h2 }
          - { label: H3, value: h3 }
          - { label: H4, value: h4 }
          - { label: H5, value: h5 }
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Huge, value: huge }
      - name: color
        type: string
        label: Color
      - name: dividing
        type: boolean
        label: Dividing
      - name: icon
        type: boolean
        label: Icon
      - name: textAlign
        type: string
        label: Text Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }

  - label: Header.Content
    tagName: Header.Content
    category: Elements
    snippet: <Header.Content>Header content</Header.Content>
    props:
      - name: children
        type: expression
        label: Children

  - label: Header.Subheader
    tagName: Header.Subheader
    category: Elements
    snippet: <Header.Subheader>Subheader text</Header.Subheader>
    props:
      - name: children
        type: expression
        label: Children

  - label: Divider
    tagName: Divider
    category: Elements
    snippet: <Divider />
    props:
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: vertical
        type: boolean
        label: Vertical
      - name: section
        type: boolean
        label: Section
      - name: clearing
        type: boolean
        label: Clearing
      - name: hidden
        type: boolean
        label: Hidden
      - name: fitted
        type: boolean
        label: Fitted

  - label: Icon
    tagName: Icon
    category: Elements
    snippet: <Icon name="user" />
    props:
      - name: name
        type: string
        label: Name
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }
          - { label: Big, value: big }
          - { label: Huge, value: huge }
      - name: color
        type: string
        label: Color
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: circular
        type: boolean
        label: Circular

  - label: Icon.Group
    tagName: Icon.Group
    category: Elements
    snippet: |
      <Icon.Group size="large">
          <Icon name="circle" />
          <Icon name="user" corner />
        </Icon.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: large }
          - { label: Big, value: big }
          - { label: Huge, value: huge }

  - label: Label
    tagName: Label
    category: Elements
    snippet: <Label color="blue">Tag</Label>
    props:
      - name: children
        type: expression
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Red, value: red }
          - { label: Orange, value: orange }
          - { label: Green, value: green }
          - { label: Blue, value: blue }
          - { label: Teal, value: teal }
          - { label: Violet, value: violet }
          - { label: Grey, value: grey }
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: tag
        type: boolean
        label: Tag
      - name: circular
        type: boolean
        label: Circular
      - name: basic
        type: boolean
        label: Basic
      - name: pointing
        type: string
        label: Pointing
        options:
          - { label: Above, value: above }
          - { label: Below, value: below }
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Label.Group
    tagName: Label.Group
    category: Elements
    snippet: |
      <Label.Group>
          <Label>Tag A</Label>
          <Label>Tag B</Label>
        </Label.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: circular
        type: boolean
        label: Circular

  - label: Segment
    tagName: Segment
    category: Elements
    snippet: <Segment>Content</Segment>
    props:
      - name: children
        type: expression
        label: Content
      - name: raised
        type: boolean
        label: Raised
      - name: stacked
        type: boolean
        label: Stacked
      - name: piled
        type: boolean
        label: Piled
      - name: basic
        type: boolean
        label: Basic
      - name: padded
        type: boolean
        label: Padded
      - name: color
        type: string
        label: Color
      - name: inverted
        type: boolean
        label: Inverted
      - name: loading
        type: boolean
        label: Loading

  - label: Segment.Group
    tagName: Segment.Group
    category: Elements
    snippet: |
      <Segment.Group>
          <Segment>Segment A</Segment>
          <Segment>Segment B</Segment>
        </Segment.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: raised
        type: boolean
        label: Raised

  - label: Container
    tagName: Container
    category: Elements
    snippet: <Container>Content</Container>
    props:
      - name: children
        type: expression
        label: Children
      - name: text
        type: boolean
        label: Text
      - name: fluid
        type: boolean
        label: Fluid
      - name: textAlign
        type: string
        label: Text Align
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }

  - label: List
    tagName: List
    category: Elements
    snippet: |
      <List bulleted>
          <List.Item>Item one</List.Item>
          <List.Item>Item two</List.Item>
        </List>
    props:
      - name: children
        type: expression
        label: Children
      - name: bulleted
        type: boolean
        label: Bulleted
      - name: ordered
        type: boolean
        label: Ordered
      - name: relaxed
        type: boolean
        label: Relaxed
      - name: divided
        type: boolean
        label: Divided
      - name: selection
        type: boolean
        label: Selection
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: List.Item
    tagName: List.Item
    category: Elements
    snippet: <List.Item>Item</List.Item>
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active

  - label: List.Icon
    tagName: List.Icon
    category: Elements
    snippet: <List.Icon name="home" />
    props:
      - name: name
        type: string
        label: Name

  - label: List.Content
    tagName: List.Content
    category: Elements
    snippet: <List.Content>Content</List.Content>
    props:
      - name: children
        type: expression
        label: Children

  - label: Image
    tagName: Image
    category: Elements
    snippet: <Image src="https://via.placeholder.com/100" size="small" />
    props:
      - name: src
        type: string
        label: Src
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: circular
        type: boolean
        label: Circular
      - name: rounded
        type: boolean
        label: Rounded
      - name: bordered
        type: boolean
        label: Bordered
      - name: centered
        type: boolean
        label: Centered
      - name: avatar
        type: boolean
        label: Avatar

  - label: Image.Group
    tagName: Image.Group
    category: Elements
    snippet: |
      <Image.Group size="tiny">
          <Image src="https://via.placeholder.com/50" />
          <Image src="https://via.placeholder.com/50" />
        </Image.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }

  - label: Loader
    tagName: Loader
    category: Elements
    snippet: <Loader active />
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: inline
        type: boolean
        label: Inline
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: inverted
        type: boolean
        label: Inverted

  - label: Dimmer
    tagName: Dimmer
    category: Elements
    snippet: <Dimmer active inverted />
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: inverted
        type: boolean
        label: Inverted

  - label: Flag
    tagName: Flag
    category: Elements
    snippet: <Flag name="us" />
    props:
      - name: name
        type: string
        label: Name

  - label: Rail
    tagName: Rail
    category: Elements
    snippet: <Rail position="left">Rail content</Rail>
    props:
      - name: children
        type: expression
        label: Children
      - name: position
        type: string
        label: Position
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }

  - label: Reveal
    tagName: Reveal
    category: Elements
    snippet: |
      <Reveal animated="fade">
          <Reveal.Content visible>
            <Image src="https://via.placeholder.com/100" size="small" />
          </Reveal.Content>
          <Reveal.Content hidden>
            <Image src="https://via.placeholder.com/100" size="small" />
          </Reveal.Content>
        </Reveal>
    props:
      - name: children
        type: expression
        label: Children
      - name: animated
        type: string
        label: Animated
        options:
          - { label: Fade, value: fade }
          - { label: Move, value: move }

  - label: Step.Group
    tagName: Step.Group
    category: Elements
    snippet: |
      <Step.Group>
          <Step active title="Order" description="Choose items" />
          <Step title="Shipping" description="Enter address" />
          <Step disabled title="Confirm" description="Review order" />
        </Step.Group>
    props:
      - name: children
        type: expression
        label: Children
      - name: ordered
        type: boolean
        label: Ordered
      - name: vertical
        type: boolean
        label: Vertical
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Step
    tagName: Step
    category: Elements
    snippet: <Step active title="Order" description="Choose items" />
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: completed
        type: boolean
        label: Completed
      - name: disabled
        type: boolean
        label: Disabled
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description

  - label: Rating
    tagName: Rating
    category: Elements
    snippet: <Rating icon="star" maxRating={5} rating={3} />
    props:
      - name: icon
        type: string
        label: Icon
      - name: maxRating
        type: number
        label: Max Rating
      - name: rating
        type: number
        label: Rating

  - label: Message
    tagName: Message
    category: Feedback
    snippet: <Message info header="Heads up" content="Body" />
    props:
      - name: children
        type: expression
        label: Children
      - name: header
        type: string
        label: Header
      - name: content
        type: string
        label: Content
      - name: success
        type: boolean
        label: Success
      - name: warning
        type: boolean
        label: Warning
      - name: error
        type: boolean
        label: Error
      - name: info
        type: boolean
        label: Info
      - name: positive
        type: boolean
        label: Positive
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }

  - label: Message.Header
    tagName: Message.Header
    category: Feedback
    snippet: <Message.Header>Message Header</Message.Header>
    props:
      - name: children
        type: expression
        label: Children

  - label: Message.Content
    tagName: Message.Content
    category: Feedback
    snippet: <Message.Content>Message content here.</Message.Content>
    props:
      - name: children
        type: expression
        label: Children

  - label: Message.List
    tagName: Message.List
    category: Feedback
    snippet: |
      <Message.List>
          <Message.Item>First item</Message.Item>
          <Message.Item>Second item</Message.Item>
        </Message.List>
    props:
      - name: children
        type: expression
        label: Children

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress percent={60} />
    props:
      - name: percent
        type: number
        label: Percent
      - name: value
        type: number
        label: Value
      - name: total
        type: number
        label: Total
      - name: color
        type: string
        label: Color
      - name: size
        type: string
        label: Size
        options:
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: indicating
        type: boolean
        label: Indicating
      - name: success
        type: boolean
        label: Success
      - name: active
        type: boolean
        label: Active
      - name: label
        type: string
        label: Label

  - label: Placeholder
    tagName: Placeholder
    category: Feedback
    snippet: |
      <Placeholder>
          <Placeholder.Header>
            <Placeholder.Line />
            <Placeholder.Line />
          </Placeholder.Header>
          <Placeholder.Paragraph>
            <Placeholder.Line />
            <Placeholder.Line />
          </Placeholder.Paragraph>
        </Placeholder>
    props:
      - name: children
        type: expression
        label: Children
      - name: fluid
        type: boolean
        label: Fluid

  - label: Placeholder.Line
    tagName: Placeholder.Line
    category: Feedback
    snippet: <Placeholder.Line length="medium" />
    props:
      - name: length
        type: string
        label: Length
        options:
          - { label: Full, value: full }
          - { label: Very Long, value: very-long }
          - { label: Long, value: long }
          - { label: Medium, value: medium }
          - { label: Short, value: short }

  - label: Accordion
    tagName: Accordion
    category: Modules
    snippet: |
      <Accordion styled>
          <Accordion.Title active>Section 1</Accordion.Title>
          <Accordion.Content active>Content 1</Accordion.Content>
          <Accordion.Title>Section 2</Accordion.Title>
          <Accordion.Content>Content 2</Accordion.Content>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Children
      - name: styled
        type: boolean
        label: Styled
      - name: fluid
        type: boolean
        label: Fluid
      - name: exclusive
        type: boolean
        label: Exclusive

  - label: Accordion.Title
    tagName: Accordion.Title
    category: Modules
    snippet: <Accordion.Title active>Section Title</Accordion.Title>
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active
      - name: index
        type: number
        label: Index

  - label: Accordion.Content
    tagName: Accordion.Content
    category: Modules
    snippet: <Accordion.Content active>Section content</Accordion.Content>
    props:
      - name: children
        type: expression
        label: Children
      - name: active
        type: boolean
        label: Active

  - label: Modal
    tagName: Modal
    category: Modules
    snippet: |
      <Modal open size="small">
          <Modal.Header>Title</Modal.Header>
          <Modal.Content>Modal body text.</Modal.Content>
          <Modal.Actions>
            <Button primary>OK</Button>
          </Modal.Actions>
        </Modal>
    props:
      - name: children
        type: expression
        label: Children
      - name: open
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: Mini, value: mini }
          - { label: Tiny, value: tiny }
          - { label: Small, value: small }
          - { label: Large, value: large }
          - { label: Fullscreen, value: fullscreen }
      - name: basic
        type: boolean
        label: Basic
      - name: dimmer
        type: string
        label: Dimmer
        options:
          - { label: Blurring, value: blurring }
          - { label: Inverted, value: inverted }

  - label: Modal.Header
    tagName: Modal.Header
    category: Modules
    snippet: <Modal.Header>Modal Title</Modal.Header>
    props:
      - name: children
        type: expression
        label: Children

  - label: Modal.Content
    tagName: Modal.Content
    category: Modules
    snippet: <Modal.Content>Modal content here.</Modal.Content>
    props:
      - name: children
        type: expression
        label: Children
      - name: image
        type: boolean
        label: Image
      - name: scrolling
        type: boolean
        label: Scrolling

  - label: Modal.Actions
    tagName: Modal.Actions
    category: Modules
    snippet: |
      <Modal.Actions>
          <Button primary>Confirm</Button>
        </Modal.Actions>
    props:
      - name: children
        type: expression
        label: Children

  - label: Modal.Description
    tagName: Modal.Description
    category: Modules
    snippet: <Modal.Description>Description text.</Modal.Description>
    props:
      - name: children
        type: expression
        label: Children

  - label: Popup
    tagName: Popup
    category: Modules
    snippet: <Popup content="Tooltip text" trigger={<Button>Hover me</Button>} />
    props:
      - name: children
        type: expression
        label: Children
      - name: content
        type: string
        label: Content
      - name: position
        type: string
        label: Position
        options:
          - { label: Top Center, value: top center }
          - { label: Bottom Center, value: bottom center }
          - { label: Left Center, value: left center }
          - { label: Right Center, value: right center }
      - name: trigger
        type: expression
        label: Trigger

  - label: Tab
    tagName: Tab
    category: Modules
    snippet: |
      <Tab panes={[
          { menuItem: 'Tab 1', render: () => <Tab.Pane>Tab 1 content</Tab.Pane> },
          { menuItem: 'Tab 2', render: () => <Tab.Pane>Tab 2 content</Tab.Pane> },
        ]} />
    props:
      - name: children
        type: expression
        label: Children
      - name: panes
        type: expression
        label: Panes
      - name: menu
        type: expression
        label: Menu

  - label: Sticky
    tagName: Sticky
    category: Modules
    snippet: <Sticky>Sticky content</Sticky>
    props:
      - name: children
        type: expression
        label: Children
      - name: offset
        type: number
        label: Offset
`;
