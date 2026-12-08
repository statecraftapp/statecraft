export const POLARIS_YAML = `name: Shopify Polaris
# Shopify Polaris — commerce-focused design system. AppProvider supplies i18n
# defaults; the Polaris CSS ships as a separate import. Icons come from
# @shopify/polaris-icons (JSX components passed to \`icon\`/\`source\`), loaded as
# an additionalModule under the \`Icons\` namespace.
#
# Roster verified against the package's actual exports at the pinned v13.9.5 —
# every listed component resolves to a top-level export (or a dotted
# sub-component of one). \`token:spacing\` props map to the Polaris space scale.
source:
  npm: "@shopify/polaris"
  version: "13.9.5"

scope:
  - AppProvider
  # Actions
  - Button
  - ButtonGroup
  - AccountConnection
  - PageActions
  # Layout & structure
  - Page
  - Card
  - BlockStack
  - InlineStack
  - InlineGrid
  - Box
  - Bleed
  - Grid
  - Layout
  - Divider
  - FormLayout
  # Typography
  - Text
  - List
  # Forms
  - TextField
  - Select
  - Checkbox
  - RadioButton
  - ChoiceList
  - RangeSlider
  - ColorPicker
  - DropZone
  - Form
  - InlineError
  - Combobox
  - Listbox
  - Autocomplete
  - Filters
  # Images & icons
  - Avatar
  - Icon
  - Thumbnail
  - Image
  - VideoThumbnail
  - KeyboardKey
  # Feedback
  - Badge
  - Banner
  - Tag
  - Spinner
  - ProgressBar
  - SkeletonBodyText
  - SkeletonDisplayText
  - SkeletonThumbnail
  - SkeletonPage
  - Toast
  - ExceptionList
  - CalloutCard
  - EmptyState
  # Tables & lists
  - DataTable
  - IndexTable
  - ResourceList
  - ResourceItem
  - DescriptionList
  - OptionList
  # Navigation
  - Tabs
  - Link
  - Pagination
  - Breadcrumbs
  - FooterHelp
  # Overlays
  - Modal
  - Popover
  - Tooltip
  - ActionList
  - Sheet
  - Collapsible
  - Scrollable

scopeNamespace: Polaris

additionalModules:
  - npm: "@shopify/polaris-icons"
    version: "9.3.1"
    scopeNamespace: Icons

stylesheets:
  - "https://esm.sh/@shopify/polaris@13.9.5/build/esm/styles.css"

providers:
  - import: AppProvider
    props:
      i18n: {}

tokens:
  colors:
    Primary: "#008060"
    Critical: "#D82C0D"
    Warning: "#FFC453"
    Success: "#00A96B"
    Info: "#2C6ECB"
  spacing:
    "100": "4px"
    "200": "8px"
    "300": "12px"
    "400": "16px"
    "500": "20px"
    "600": "24px"
    "800": "32px"
    "1000": "40px"
    "1200": "48px"

components:
  # ============================ Actions ============================
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button variant="primary">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Plain, value: plain }
          - { label: Primary, value: primary }
          - { label: Secondary, value: secondary }
          - { label: Tertiary, value: tertiary }
          - { label: Monochrome plain, value: monochromePlain }
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Critical, value: critical }
          - { label: Success, value: success }
      - name: size
        type: string
        label: Size
        options:
          - { label: Micro, value: micro }
          - { label: Slim, value: slim }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: icon
        type: icon
        iconSource: Icons
        iconNames: [PlusIcon, EditIcon, DeleteIcon, SearchIcon, ExportIcon, ImportIcon]
        label: Icon
      - name: fullWidth
        type: boolean
        label: Full Width
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button>Cancel</Button>
          <Button variant="primary">Save</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Buttons
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Segmented, value: segmented }
      - name: gap
        type: string
        label: Gap
        options:
          - { label: Extra tight, value: extraTight }
          - { label: Loose, value: loose }
      - name: fullWidth
        type: boolean
        label: Full Width

  - label: AccountConnection
    tagName: AccountConnection
    category: Buttons
    snippet: |
      <AccountConnection title="Example App" details="No account connected" action={{ content: 'Connect' }} />
    props:
      - name: title
        type: string
        label: Title
      - name: details
        type: string
        label: Details
      - name: connected
        type: boolean
        label: Connected
      - name: action
        type: expression
        label: Action

  - label: PageActions
    tagName: PageActions
    category: Buttons
    snippet: |
      <PageActions primaryAction={{ content: 'Save' }} secondaryActions={[{ content: 'Delete' }]} />
    props:
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: secondaryActions
        type: expression
        label: Secondary Actions

  # ============================ Layout & structure ============================
  - label: Page
    tagName: Page
    category: Containers
    snippet: |
      <Page title="Page title" subtitle="Subtitle">
          <Card>Page content</Card>
        </Page>
    props:
      - name: title
        type: string
        label: Title
      - name: subtitle
        type: string
        label: Subtitle
      - name: children
        type: expression
        label: Content
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: backAction
        type: expression
        label: Back Action
      - name: fullWidth
        type: boolean
        label: Full Width
      - name: narrowWidth
        type: boolean
        label: Narrow Width

  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card>
          <Text as="h2" variant="headingSm">Card title</Text>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: token
        tokenKind: spacing
        label: Padding
      - name: background
        type: string
        label: Background
        options:
          - { label: Surface, value: bg-surface }
          - { label: Surface secondary, value: bg-surface-secondary }
      - name: roundedAbove
        type: string
        label: Rounded Above
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: BlockStack
    tagName: BlockStack
    category: Containers
    snippet: |
      <BlockStack gap="400">
          <div>One</div>
          <div>Two</div>
        </BlockStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Space around, value: space-around }
          - { label: Space between, value: space-between }
      - name: inlineAlign
        type: string
        label: Inline Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Stretch, value: stretch }

  - label: InlineStack
    tagName: InlineStack
    category: Containers
    snippet: |
      <InlineStack gap="400">
          <Button>One</Button>
          <Button>Two</Button>
        </InlineStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: align
        type: string
        label: Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Space around, value: space-around }
          - { label: Space between, value: space-between }
      - name: blockAlign
        type: string
        label: Block Align
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Baseline, value: baseline }
      - name: wrap
        type: boolean
        label: Wrap

  - label: InlineGrid
    tagName: InlineGrid
    category: Containers
    snippet: |
      <InlineGrid columns={3} gap="400">
          <div>One</div>
          <div>Two</div>
          <div>Three</div>
        </InlineGrid>
    props:
      - name: children
        type: expression
        label: Content
      - name: columns
        type: expression
        label: Columns
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: alignItems
        type: string
        label: Align Items
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }

  - label: Box
    tagName: Box
    category: Containers
    snippet: |
      <Box padding="400" background="bg-surface-secondary" borderRadius="200">
          Box content
        </Box>
    props:
      - name: children
        type: expression
        label: Content
      - name: padding
        type: token
        tokenKind: spacing
        label: Padding
      - name: background
        type: string
        label: Background
      - name: borderRadius
        type: token
        tokenKind: radii
        label: Border Radius
      - name: borderWidth
        type: token
        tokenKind: borderWidth
        label: Border Width
      - name: minHeight
        type: string
        label: Min Height

  - label: Bleed
    tagName: Bleed
    category: Containers
    snippet: |
      <Bleed marginInline="400">
          Bleed content
        </Bleed>
    props:
      - name: children
        type: expression
        label: Content
      - name: marginInline
        type: token
        tokenKind: spacing
        label: Margin Inline
      - name: marginBlock
        type: token
        tokenKind: spacing
        label: Margin Block

  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
      <Grid>
          <Grid.Cell columnSpan={{ xs: 6, sm: 3 }}>One</Grid.Cell>
          <Grid.Cell columnSpan={{ xs: 6, sm: 3 }}>Two</Grid.Cell>
        </Grid>
    props:
      - name: children
        type: expression
        label: Cells
      - name: columns
        type: expression
        label: Columns
      - name: gap
        type: expression
        label: Gap

  - label: Layout
    tagName: Layout
    category: Containers
    snippet: |
      <Layout>
          <Layout.Section>
            <Card>Main content</Card>
          </Layout.Section>
          <Layout.Section variant="oneThird">
            <Card>Sidebar</Card>
          </Layout.Section>
        </Layout>
    props:
      - name: children
        type: expression
        label: Sections

  - label: Layout.Section
    tagName: Layout.Section
    category: Containers
    snippet: |
      <Layout.Section>
          <Card>Section content</Card>
        </Layout.Section>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: One third, value: oneThird }
          - { label: One half, value: oneHalf }
          - { label: Full width, value: fullWidth }

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: borderColor
        type: token
        tokenKind: color
        label: Border Color
      - name: borderWidth
        type: token
        tokenKind: borderWidth
        label: Border Width

  - label: FormLayout
    tagName: FormLayout
    category: Containers
    snippet: |
      <FormLayout>
          <TextField label="Name" autoComplete="off" />
          <TextField label="Email" type="email" autoComplete="off" />
        </FormLayout>
    props:
      - name: children
        type: expression
        label: Content

  - label: FormLayout.Group
    tagName: FormLayout.Group
    category: Containers
    snippet: |
      <FormLayout.Group title="Dimensions">
          <TextField label="Width" autoComplete="off" />
          <TextField label="Height" autoComplete="off" />
        </FormLayout.Group>
    props:
      - name: children
        type: expression
        label: Content
      - name: title
        type: string
        label: Title
      - name: condensed
        type: boolean
        label: Condensed

  # ============================ Typography ============================
  - label: Text
    tagName: Text
    category: Text
    snippet: <Text as="p" variant="bodyMd">Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
        options:
          - { label: p, value: p }
          - { label: span, value: span }
          - { label: h1, value: h1 }
          - { label: h2, value: h2 }
          - { label: h3, value: h3 }
          - { label: h4, value: h4 }
          - { label: h5, value: h5 }
          - { label: h6, value: h6 }
          - { label: legend, value: legend }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Heading XS, value: headingXs }
          - { label: Heading SM, value: headingSm }
          - { label: Heading MD, value: headingMd }
          - { label: Heading LG, value: headingLg }
          - { label: Heading XL, value: headingXl }
          - { label: Body XS, value: bodyXs }
          - { label: Body SM, value: bodySm }
          - { label: Body MD, value: bodyMd }
          - { label: Body LG, value: bodyLg }
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Subdued, value: subdued }
          - { label: Critical, value: critical }
          - { label: Success, value: success }
          - { label: Caution, value: caution }
          - { label: Magic, value: magic }
      - name: fontWeight
        type: string
        label: Font Weight
        options:
          - { label: Regular, value: regular }
          - { label: Medium, value: medium }
          - { label: Semibold, value: semibold }
          - { label: Bold, value: bold }
      - name: alignment
        type: string
        label: Alignment
        options:
          - { label: Start, value: start }
          - { label: Center, value: center }
          - { label: End, value: end }
          - { label: Justify, value: justify }
      - name: truncate
        type: boolean
        label: Truncate

  - label: List
    tagName: List
    category: Text
    snippet: |
      <List type="bullet">
          <List.Item>First item</List.Item>
          <List.Item>Second item</List.Item>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: type
        type: string
        label: Type
        options:
          - { label: Bullet, value: bullet }
          - { label: Number, value: number }
      - name: gap
        type: string
        label: Gap
        options:
          - { label: Loose, value: loose }
          - { label: Tight, value: tight }

  - label: List.Item
    tagName: List.Item
    category: Text
    snippet: <List.Item>List item</List.Item>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Forms ============================
  - label: TextField
    tagName: TextField
    category: Forms
    snippet: <TextField label="Label" autoComplete="off" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Email, value: email }
          - { label: Number, value: number }
          - { label: Password, value: password }
          - { label: Search, value: search }
          - { label: Tel, value: tel }
          - { label: URL, value: url }
      - name: autoComplete
        type: string
        label: Auto Complete
      - name: multiline
        type: number
        label: Multiline
      - name: error
        type: string
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  - label: Select
    tagName: Select
    category: Forms
    snippet: <Select label="Choose" options={['One', 'Two', 'Three']} />
    props:
      - name: label
        type: string
        label: Label
      - name: options
        type: expression
        label: Options
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: error
        type: string
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox label="Accept terms" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: helpText
        type: string
        label: Help Text
      - name: error
        type: string
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  - label: RadioButton
    tagName: RadioButton
    category: Forms
    snippet: <RadioButton label="Option" checked />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: helpText
        type: string
        label: Help Text
      - name: disabled
        type: boolean
        label: Disabled

  - label: ChoiceList
    tagName: ChoiceList
    category: Forms
    snippet: |
      <ChoiceList title="Pick one" choices={[{ label: 'Option A', value: 'a' }, { label: 'Option B', value: 'b' }]} selected={['a']} />
    props:
      - name: title
        type: string
        label: Title
      - name: choices
        type: expression
        label: Choices
      - name: selected
        type: expression
        label: Selected
      - name: allowMultiple
        type: boolean
        label: Allow Multiple

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    snippet: <RangeSlider label="Opacity" value={40} min={0} max={100} />
    props:
      - name: label
        type: string
        label: Label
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
      - name: output
        type: boolean
        label: Output
      - name: disabled
        type: boolean
        label: Disabled

  - label: ColorPicker
    tagName: ColorPicker
    category: Forms
    snippet: |
      <ColorPicker color={{ hue: 120, brightness: 1, saturation: 1 }} />
    props:
      - name: color
        type: expression
        label: Color
      - name: allowAlpha
        type: boolean
        label: Allow Alpha

  - label: DropZone
    tagName: DropZone
    category: Forms
    snippet: |
      <DropZone>
          <DropZone.FileUpload />
        </DropZone>
    props:
      - name: children
        type: expression
        label: Content
      - name: accept
        type: string
        label: Accept
      - name: type
        type: string
        label: Type
        options:
          - { label: File, value: file }
          - { label: Image, value: image }
      - name: allowMultiple
        type: boolean
        label: Allow Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Form
    tagName: Form
    category: Forms
    snippet: |
      <Form onSubmit={() => {}}>
          <FormLayout>
            <TextField label="Email" type="email" autoComplete="email" />
            <Button submit>Submit</Button>
          </FormLayout>
        </Form>
    props:
      - name: children
        type: expression
        label: Content
      - name: onSubmit
        type: expression
        label: On Submit
      - name: preventDefault
        type: boolean
        label: Prevent Default

  - label: InlineError
    tagName: InlineError
    category: Forms
    snippet: <InlineError message="Store name is required" fieldID="storeName" />
    props:
      - name: message
        type: string
        label: Message
      - name: fieldID
        type: string
        label: Field ID

  - label: Combobox
    tagName: Combobox
    category: Forms
    snippet: |
      <Combobox activator={<Combobox.TextField label="Search" autoComplete="off" />}>
          <Listbox>
            <Listbox.Option value="a">Option A</Listbox.Option>
          </Listbox>
        </Combobox>
    props:
      - name: children
        type: expression
        label: Content
      - name: allowMultiple
        type: boolean
        label: Allow Multiple

  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: |
      <Autocomplete options={[{ value: 'a', label: 'Option A' }]} selected={[]} textField={<Autocomplete.TextField label="Search" autoComplete="off" />} onSelect={() => {}} />
    props:
      - name: options
        type: expression
        label: Options
      - name: selected
        type: expression
        label: Selected
      - name: allowMultiple
        type: boolean
        label: Allow Multiple
      - name: loading
        type: boolean
        label: Loading

  - label: Filters
    tagName: Filters
    category: Forms
    snippet: <Filters filters={[]} queryValue="" queryPlaceholder="Search" onQueryChange={() => {}} onQueryClear={() => {}} onClearAll={() => {}} />
    props:
      - name: filters
        type: expression
        label: Filters
      - name: queryValue
        type: string
        label: Query Value
      - name: queryPlaceholder
        type: string
        label: Query Placeholder

  # ============================ Images & icons ============================
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="Dom White" initials="DW" />
    props:
      - name: name
        type: string
        label: Name
      - name: source
        type: string
        label: Source
      - name: initials
        type: string
        label: Initials
      - name: size
        type: string
        label: Size
        options:
          - { label: XS, value: xs }
          - { label: SM, value: sm }
          - { label: MD, value: md }
          - { label: LG, value: lg }
          - { label: XL, value: xl }
      - name: customer
        type: boolean
        label: Customer

  - label: Icon
    tagName: Icon
    category: Data
    snippet: <Icon source={Icons.HomeIcon} />
    props:
      - name: source
        type: icon
        iconSource: Icons
        iconNames: [HomeIcon, SearchIcon, SettingsIcon, OrderIcon, ProductIcon, CartIcon]
        label: Source
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Base, value: base }
          - { label: Subdued, value: subdued }
          - { label: Critical, value: critical }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
          - { label: Primary, value: primary }
          - { label: Info, value: info }
          - { label: Magic, value: magic }

  - label: Thumbnail
    tagName: Thumbnail
    category: Data
    snippet: <Thumbnail source="https://picsum.photos/120" alt="Thumbnail" size="medium" />
    props:
      - name: source
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extraSmall }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image source="https://picsum.photos/320/180" alt="Image" />
    props:
      - name: source
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt

  - label: VideoThumbnail
    tagName: VideoThumbnail
    category: Data
    snippet: <VideoThumbnail thumbnailUrl="https://picsum.photos/320/180" videoLength={80} />
    props:
      - name: thumbnailUrl
        type: string
        label: Thumbnail URL
      - name: videoLength
        type: number
        label: Video Length

  - label: KeyboardKey
    tagName: KeyboardKey
    category: Data
    snippet: <KeyboardKey>Ctrl</KeyboardKey>
    props:
      - name: children
        type: expression
        label: Key
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }

  # ============================ Feedback ============================
  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge tone="success">Active</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Critical, value: critical }
          - { label: Attention, value: attention }
          - { label: New, value: new }
          - { label: Magic, value: magic }
          - { label: Read only, value: read-only }
          - { label: Enabled, value: enabled }
      - name: progress
        type: string
        label: Progress
        options:
          - { label: Incomplete, value: incomplete }
          - { label: Partially complete, value: partiallyComplete }
          - { label: Complete, value: complete }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }

  - label: Banner
    tagName: Banner
    category: Feedback
    snippet: <Banner title="Order shipped" tone="success">Your order is on its way.</Banner>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Info, value: info }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
          - { label: Critical, value: critical }
      - name: hideIcon
        type: boolean
        label: Hide Icon

  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag>Wholesale</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: url
        type: string
        label: URL
      - name: size
        type: string
        label: Size
        options:
          - { label: Large, value: large }
      - name: disabled
        type: boolean
        label: Disabled

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner accessibilityLabel="Loading" size="large" />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Large, value: large }
      - name: accessibilityLabel
        type: string
        label: Accessibility Label

  - label: ProgressBar
    tagName: ProgressBar
    category: Feedback
    snippet: <ProgressBar progress={60} />
    props:
      - name: progress
        type: number
        label: Progress
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
      - name: tone
        type: string
        label: Tone
        options:
          - { label: Highlight, value: highlight }
          - { label: Primary, value: primary }
          - { label: Success, value: success }
          - { label: Critical, value: critical }
      - name: animated
        type: boolean
        label: Animated

  - label: SkeletonBodyText
    tagName: SkeletonBodyText
    category: Feedback
    snippet: <SkeletonBodyText lines={3} />
    props:
      - name: lines
        type: number
        label: Lines

  - label: SkeletonDisplayText
    tagName: SkeletonDisplayText
    category: Feedback
    snippet: <SkeletonDisplayText size="medium" />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }
          - { label: Extra large, value: extraLarge }

  - label: SkeletonThumbnail
    tagName: SkeletonThumbnail
    category: Feedback
    snippet: <SkeletonThumbnail size="medium" />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: Extra small, value: extraSmall }
          - { label: Small, value: small }
          - { label: Medium, value: medium }
          - { label: Large, value: large }

  - label: SkeletonPage
    tagName: SkeletonPage
    category: Feedback
    snippet: |
      <SkeletonPage title="Products" primaryAction>
          <Card><SkeletonBodyText /></Card>
        </SkeletonPage>
    props:
      - name: title
        type: string
        label: Title
      - name: primaryAction
        type: boolean
        label: Primary Action
      - name: fullWidth
        type: boolean
        label: Full Width
      - name: narrowWidth
        type: boolean
        label: Narrow Width

  - label: Toast
    tagName: Toast
    category: Feedback
    description: Normally rendered inside a Frame; this static snippet shows the message bar.
    snippet: <Toast content="Changes saved" onDismiss={() => {}} />
    props:
      - name: content
        type: string
        label: Content
      - name: error
        type: boolean
        label: Error
      - name: duration
        type: number
        label: Duration

  - label: ExceptionList
    tagName: ExceptionList
    category: Feedback
    snippet: |
      <ExceptionList items={[{ description: 'This product is out of stock.' }]} />
    props:
      - name: items
        type: expression
        label: Items

  - label: CalloutCard
    tagName: CalloutCard
    category: Feedback
    snippet: |
      <CalloutCard title="Customize the style of your checkout" illustration="https://picsum.photos/120" primaryAction={{ content: 'Customize' }}>
          <p>Upload your store's logo and choose colors.</p>
        </CalloutCard>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: illustration
        type: string
        label: Illustration
      - name: primaryAction
        type: expression
        label: Primary Action

  - label: EmptyState
    tagName: EmptyState
    category: Feedback
    snippet: |
      <EmptyState heading="Manage your inventory" image="https://picsum.photos/240/180" action={{ content: 'Add product' }}>
          <p>Track and receive your incoming inventory.</p>
        </EmptyState>
    props:
      - name: heading
        type: string
        label: Heading
      - name: children
        type: expression
        label: Content
      - name: image
        type: string
        label: Image
      - name: action
        type: expression
        label: Action
      - name: fullWidth
        type: boolean
        label: Full Width

  # ============================ Tables & lists ============================
  - label: DataTable
    tagName: DataTable
    category: Data
    snippet: |
      <DataTable columnContentTypes={['text', 'numeric']} headings={['Product', 'Price']} rows={[['Olympus Camera', '$1,000'], ['Tripod', '$80']]} />
    props:
      - name: columnContentTypes
        type: expression
        label: Column Content Types
      - name: headings
        type: expression
        label: Headings
      - name: rows
        type: expression
        label: Rows
      - name: increasedTableDensity
        type: boolean
        label: Increased Density
      - name: hasZebraStripingOnData
        type: boolean
        label: Zebra Striping

  - label: IndexTable
    tagName: IndexTable
    category: Data
    description: Data-heavy table — this snippet is a minimal static example.
    snippet: |
      <IndexTable headings={[{ title: 'Name' }, { title: 'Location' }]} itemCount={1} selectable={false}>
          <IndexTable.Row id="1" position={0}>
            <IndexTable.Cell>Mae Jemison</IndexTable.Cell>
            <IndexTable.Cell>Decatur, USA</IndexTable.Cell>
          </IndexTable.Row>
        </IndexTable>
    props:
      - name: headings
        type: expression
        label: Headings
      - name: itemCount
        type: number
        label: Item Count
      - name: selectable
        type: boolean
        label: Selectable
      - name: children
        type: expression
        label: Rows

  - label: ResourceList
    tagName: ResourceList
    category: Data
    snippet: |
      <ResourceList
          items={[{ id: '1', name: 'Mae Jemison' }]}
          renderItem={(item) => (
            <ResourceItem id={item.id} accessibilityLabel={item.name}>
              <Text as="span" fontWeight="bold">{item.name}</Text>
            </ResourceItem>
          )}
        />
    props:
      - name: items
        type: expression
        label: Items
      - name: renderItem
        type: expression
        label: Render Item
      - name: showHeader
        type: boolean
        label: Show Header

  - label: ResourceItem
    tagName: ResourceItem
    category: Data
    snippet: |
      <ResourceItem id="1" accessibilityLabel="View details">
          <Text as="span" fontWeight="bold">Mae Jemison</Text>
        </ResourceItem>
    props:
      - name: id
        type: string
        label: ID
      - name: children
        type: expression
        label: Content
      - name: url
        type: string
        label: URL

  - label: DescriptionList
    tagName: DescriptionList
    category: Data
    snippet: |
      <DescriptionList items={[{ term: 'Weight', description: '1.5 kg' }, { term: 'Length', description: '20 cm' }]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: gap
        type: string
        label: Gap
        options:
          - { label: Tight, value: tight }
          - { label: Loose, value: loose }

  - label: OptionList
    tagName: OptionList
    category: Data
    snippet: |
      <OptionList title="Inventory location" options={[{ value: 'a', label: 'Warehouse A' }, { value: 'b', label: 'Warehouse B' }]} selected={['a']} onChange={() => {}} />
    props:
      - name: title
        type: string
        label: Title
      - name: options
        type: expression
        label: Options
      - name: selected
        type: expression
        label: Selected
      - name: allowMultiple
        type: boolean
        label: Allow Multiple

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs tabs={[{ id: 'all', content: 'All' }, { id: 'active', content: 'Active' }]} selected={0} onSelect={() => {}} />
    props:
      - name: tabs
        type: expression
        label: Tabs
      - name: selected
        type: number
        label: Selected
      - name: fitted
        type: boolean
        label: Fitted

  - label: Link
    tagName: Link
    category: Navigation
    snippet: <Link url="#">Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: url
        type: string
        label: URL
      - name: external
        type: boolean
        label: External
      - name: monochrome
        type: boolean
        label: Monochrome
      - name: removeUnderline
        type: boolean
        label: Remove Underline

  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination hasPrevious hasNext label="Page 1 of 5" onPrevious={() => {}} onNext={() => {}} />
    props:
      - name: hasPrevious
        type: boolean
        label: Has Previous
      - name: hasNext
        type: boolean
        label: Has Next
      - name: label
        type: string
        label: Label

  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs backAction={{ content: 'Products', url: '#' }} />
    props:
      - name: backAction
        type: expression
        label: Back Action

  - label: FooterHelp
    tagName: FooterHelp
    category: Navigation
    snippet: <FooterHelp>Learn more about fulfilling orders.</FooterHelp>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Overlays ============================
  - label: Modal
    tagName: Modal
    category: Overlays
    snippet: |
      <Modal open title="Reach more shoppers" primaryAction={{ content: 'Add' }} secondaryActions={[{ content: 'Cancel' }]} onClose={() => {}}>
          <Modal.Section>Use Shopify's free marketing tools.</Modal.Section>
        </Modal>
    props:
      - name: title
        type: string
        label: Title
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content
      - name: primaryAction
        type: expression
        label: Primary Action
      - name: secondaryActions
        type: expression
        label: Secondary Actions
      - name: large
        type: boolean
        label: Large

  - label: Popover
    tagName: Popover
    category: Overlays
    snippet: |
      <Popover active activator={<Button>Open</Button>} onClose={() => {}}>
          <ActionList items={[{ content: 'Import' }, { content: 'Export' }]} />
        </Popover>
    props:
      - name: active
        type: boolean
        label: Active
      - name: activator
        type: expression
        label: Activator
      - name: children
        type: expression
        label: Content
      - name: preferredAlignment
        type: string
        label: Preferred Alignment
        options:
          - { label: Left, value: left }
          - { label: Center, value: center }
          - { label: Right, value: right }

  - label: Tooltip
    tagName: Tooltip
    category: Overlays
    snippet: |
      <Tooltip content="This order has a fraud risk">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: content
        type: string
        label: Content
      - name: children
        type: expression
        label: Trigger
      - name: preferredPosition
        type: string
        label: Preferred Position
        options:
          - { label: Above, value: above }
          - { label: Below, value: below }
          - { label: Most space, value: mostSpace }
      - name: dismissOnMouseOut
        type: boolean
        label: Dismiss On Mouse Out

  - label: ActionList
    tagName: ActionList
    category: Overlays
    snippet: |
      <ActionList items={[{ content: 'Import file' }, { content: 'Export file' }]} />
    props:
      - name: items
        type: expression
        label: Items
      - name: sections
        type: expression
        label: Sections

  - label: Sheet
    tagName: Sheet
    category: Overlays
    snippet: |
      <Sheet open accessibilityLabel="Manage sales channels" onClose={() => {}}>
          <div style={{ padding: 16 }}>Sheet content</div>
        </Sheet>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: accessibilityLabel
        type: string
        label: Accessibility Label

  - label: Collapsible
    tagName: Collapsible
    category: Overlays
    snippet: |
      <Collapsible open id="basic-collapsible">
          <Card>Collapsible content</Card>
        </Collapsible>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open
      - name: id
        type: string
        label: ID

  - label: Scrollable
    tagName: Scrollable
    category: Overlays
    snippet: |
      <Scrollable shadow style={{ height: 160 }}>
          Scrollable content goes here.
        </Scrollable>
    props:
      - name: children
        type: expression
        label: Content
      - name: shadow
        type: boolean
        label: Shadow
      - name: horizontal
        type: boolean
        label: Horizontal
      - name: vertical
        type: boolean
        label: Vertical
`;
