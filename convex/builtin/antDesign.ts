export const ANT_DESIGN_YAML = `name: Ant Design
# Self-contained: antd is loaded from esm.sh at runtime, the dark algorithm
# is wired in via \`$ref: theme.darkAlgorithm\`, and runtime styles are
# routed into the iframe via @ant-design/cssinjs's StyleProvider.
source:
  npm: "antd"
  version: "5.22.0"
  # antd's dependency graph contains packages whose CJS builds emit dynamic
  # \`Object.defineProperty\` re-exports that esm.sh's static analyzer can't
  # see, so named imports like \`import { FastColor }\` fail through the
  # normal esm.sh entrypoint. We dodge this by \`external\`-izing those
  # packages at antd's top level so esm.sh emits bare-specifier imports for
  # them inside its bundles — and then the host importmap (index.html) points
  # each specifier at an esm.sh URL with \`?exports=Name1,Name2\`, which is
  # esm.sh's documented escape hatch for forcing a named export to be
  # synthesized from the default export. @ant-design/colors still needs a
  # pinned version (v6 has native named preset exports; v7/v8 don't) — that
  # pin lives in the importmap URL rather than in \`deps\` here, so every
  # bare import resolves to one module instance.
  # If a future user-authored design system hits the same class of error
  # ("doesn't provide an export named: '…'"), this is the pattern to reach
  # for: add the package to \`external\` and register an importmap entry for
  # it with \`?exports=…\`.
  external:
    - "@ant-design/colors"
    - "@ant-design/fast-color"
    - "@rc-component/qrcode"

# Binds the entire antd module to \`antd\` in scope so JSX can use
# \`<antd.Button>\`, \`<antd.Flex>\` without listing every export.
scopeNamespace: antd

scope:
  - ConfigProvider
  - theme
  - Flex
  - Space
  - Row
  - Col
  - Layout
  - Divider
  - Card
  - Collapse
  - Splitter
  - Typography
  - Button
  - FloatButton
  - Dropdown
  - Input
  - InputNumber
  - Select
  - AutoComplete
  - Cascader
  - TreeSelect
  - Mentions
  - Checkbox
  - Radio
  - Switch
  - Slider
  - Rate
  - DatePicker
  - TimePicker
  - ColorPicker
  - Upload
  - Transfer
  - Form
  - Table
  - List
  - Descriptions
  - Statistic
  - Tag
  - Badge
  - Avatar
  - Image
  - Carousel
  - Calendar
  - Timeline
  - Tree
  - Tooltip
  - Popover
  - QRCode
  - Segmented
  - Tabs
  - Steps
  - Menu
  - Breadcrumb
  - Pagination
  - Anchor
  - Alert
  - Progress
  - Spin
  - Result
  - Empty
  - Skeleton
  - Modal
  - Drawer
  - Popconfirm
  - Tour
  - Watermark
  - Affix

providers:
  - import: ConfigProvider
    # \`$ref\` resolves to the named export at resolve time — here,
    # mod.theme.darkAlgorithm (antd's dark color algorithm).
    props:
      theme:
        algorithm:
          $ref: theme.darkAlgorithm
        token:
          colorPrimary: "#1677ff"
          borderRadius: 6
          fontFamily: "'DM Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"

# antd styles components via its own cssinjs runtime. Declaring
# \`kind: antd-cssinjs\` tells the resolver to load @ant-design/cssinjs and
# wrap the preview in its StyleProvider so styles land in the iframe.
styleCache:
  kind: antd-cssinjs

# DM Sans is referenced by antd's theme token above but isn't one of the
# iframe's default-loaded families — declare it here so buildFrameSrcdoc
# injects the stylesheet link and the font actually renders.
fonts:
  - family: DM Sans
    url: "https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&display=swap"

globalCss: |
  body {
    padding: 16px;
    min-height: 100%;
    background: #141414;
  }

tokens:
  colors:
    Primary: "#1677ff"
    Success: "#52c41a"
    Warning: "#faad14"
    Error: "#f5222d"
    Red: "#f5222d"
    Orange: "#fa541c"
    Gold: "#faad14"
    Green: "#52c41a"
    Cyan: "#13c2c2"
    Blue: "#1677ff"
    Purple: "#722ed1"
    Magenta: "#eb2f96"
  spacing:
    xxs: "4px"
    xs: "8px"
    sm: "12px"
    md: "16px"
    lg: "20px"
    xl: "24px"
    xxl: "32px"
  radii:
    None: "0"
    sm: "4px"
    default: "6px"
    lg: "8px"
    round: "9999px"

components:
  # --- Layout & Containers ---
  - label: Flex
    tagName: Flex
    category: Containers
    snippet: |
        <Flex vertical gap="middle">

        </Flex>
    props:
      - name: vertical
        type: boolean
        label: Vertical
      - name: justify
        type: string
        label: Justify
        options:
          - { label: flex-start, value: "flex-start" }
          - { label: center, value: "center" }
          - { label: flex-end, value: "flex-end" }
          - { label: space-between, value: "space-between" }
          - { label: space-around, value: "space-around" }
      - name: align
        type: string
        label: Align
        options:
          - { label: flex-start, value: "flex-start" }
          - { label: center, value: "center" }
          - { label: flex-end, value: "flex-end" }
          - { label: stretch, value: "stretch" }
      - name: gap
        type: string
        label: Gap
        options:
          - { label: small, value: "small" }
          - { label: middle, value: "middle" }
          - { label: large, value: "large" }
      - name: wrap
        type: boolean
        label: Wrap
      - name: children
        type: expression
        label: Content (JSX)
  - label: Space
    tagName: Space
    category: Containers
    snippet: |
        <Space direction="vertical" size="middle">

        </Space>
    props:
      - name: direction
        type: string
        label: Direction
        iconOptions:
          - { value: "horizontal", iconKey: arrow-right, title: Horizontal }
          - { value: "vertical", iconKey: arrow-down, title: Vertical }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: middle, value: "middle" }
          - { label: large, value: "large" }
      - name: align
        type: string
        label: Align
        options:
          - { label: start, value: "start" }
          - { label: end, value: "end" }
          - { label: center, value: "center" }
          - { label: baseline, value: "baseline" }
      - name: wrap
        type: boolean
        label: Wrap
      - name: children
        type: expression
        label: Content (JSX)
  - label: Row
    tagName: Row
    category: Containers
    snippet: |
        <Row gutter={16}>
          <Col span={12}><div style={{ background: "#1677ff33", padding: 16 }}>col-12</div></Col>
          <Col span={12}><div style={{ background: "#1677ff22", padding: 16 }}>col-12</div></Col>
        </Row>
    props:
      - name: gutter
        type: number
        label: Gutter
      - name: justify
        type: string
        label: Justify
        options:
          - { label: start, value: "start" }
          - { label: end, value: "end" }
          - { label: center, value: "center" }
          - { label: space-around, value: "space-around" }
          - { label: space-between, value: "space-between" }
      - name: align
        type: string
        label: Align
        options:
          - { label: top, value: "top" }
          - { label: middle, value: "middle" }
          - { label: bottom, value: "bottom" }
      - name: wrap
        type: boolean
        label: Wrap
      - name: children
        type: expression
        label: Content (JSX)
  - label: Col
    tagName: Col
    category: Containers
    snippet: |
        <Col span={12}>
          <div style={{ background: "#1677ff33", padding: 16 }}>Column</div>
        </Col>
    props:
      - name: span
        type: number
        label: Span
      - name: offset
        type: number
        label: Offset
      - name: push
        type: number
        label: Push
      - name: pull
        type: number
        label: Pull
      - name: flex
        type: string
        label: Flex
      - name: children
        type: expression
        label: Content (JSX)
  - label: Layout
    tagName: Layout
    category: Containers
    snippet: |
        <Layout>
          <Layout.Header style={{ color: "#fff" }}>Header</Layout.Header>
          <Layout>
            <Layout.Sider style={{ color: "#fff" }}>Sider</Layout.Sider>
            <Layout.Content style={{ padding: 16, color: "#fff" }}>Content</Layout.Content>
          </Layout>
          <Layout.Footer style={{ textAlign: "center" }}>Footer</Layout.Footer>
        </Layout>
    props:
      - name: hasSider
        type: boolean
        label: Has sider
      - name: children
        type: expression
        label: Content (JSX)
  - label: Layout.Header
    tagName: Layout.Header
    category: Containers
    snippet: |
        <Layout.Header style={{ color: "#fff" }}>Header</Layout.Header>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Layout.Sider
    tagName: Layout.Sider
    category: Containers
    snippet: |
        <Layout.Sider width={200} collapsible style={{ color: "#fff" }}>Sider</Layout.Sider>
    props:
      - name: width
        type: number
        label: Width
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: collapsed
        type: boolean
        label: Collapsed
      - name: theme
        type: string
        label: Theme
        options:
          - { label: light, value: "light" }
          - { label: dark, value: "dark" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Layout.Content
    tagName: Layout.Content
    category: Containers
    snippet: |
        <Layout.Content style={{ padding: 16, color: "#fff" }}>Content</Layout.Content>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Layout.Footer
    tagName: Layout.Footer
    category: Containers
    snippet: |
        <Layout.Footer style={{ textAlign: "center" }}>Footer</Layout.Footer>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider>Text</Divider>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: left, value: "left" }
          - { label: right, value: "right" }
          - { label: center, value: "center" }
      - name: dashed
        type: boolean
        label: Dashed
      - name: plain
        type: boolean
        label: Plain
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
        <Card title="Card title">
          <p>Card content</p>
        </Card>
    props:
      - name: title
        type: string
        label: Title
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: borderless, value: "borderless" }
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: small, value: "small" }
      - name: hoverable
        type: boolean
        label: Hoverable
      - name: loading
        type: boolean
        label: Loading
      - name: children
        type: expression
        label: Content (JSX)
  - label: Collapse
    tagName: Collapse
    category: Containers
    snippet: |
        <Collapse items={[
          { key: "1", label: "Panel 1", children: <p>Content 1</p> },
          { key: "2", label: "Panel 2", children: <p>Content 2</p> }
        ]} />
    props:
      - name: accordion
        type: boolean
        label: Accordion
      - name: bordered
        type: boolean
        label: Bordered
      - name: ghost
        type: boolean
        label: Ghost
      - name: defaultActiveKey
        type: expression
        label: Default active key
      - name: items
        type: expression
        label: Items
  - label: Splitter
    tagName: Splitter
    category: Containers
    snippet: |
        <Splitter style={{ height: 160, boxShadow: "0 0 0 1px rgba(255,255,255,0.12)" }}>
          <Splitter.Panel>
            <div style={{ padding: 16, color: "#fff" }}>Left</div>
          </Splitter.Panel>
          <Splitter.Panel>
            <div style={{ padding: 16, color: "#fff" }}>Right</div>
          </Splitter.Panel>
        </Splitter>
    props:
      - name: layout
        type: string
        label: Layout
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Splitter.Panel
    tagName: Splitter.Panel
    category: Containers
    snippet: |
        <Splitter.Panel>
          <div style={{ padding: 16, color: "#fff" }}>Panel</div>
        </Splitter.Panel>
    props:
      - name: children
        type: expression
        label: Content (JSX)

  # --- Typography ---
  - label: Title
    tagName: Typography.Title
    category: Typography
    snippet: <Typography.Title level={3}>Heading</Typography.Title>
    props:
      - name: level
        type: string
        label: Level
        options:
          - { label: "1", value: "1" }
          - { label: "2", value: "2" }
          - { label: "3", value: "3" }
          - { label: "4", value: "4" }
          - { label: "5", value: "5" }
      - name: type
        type: string
        label: Type
        options:
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: warning, value: "warning" }
          - { label: danger, value: "danger" }
      - name: mark
        type: boolean
        label: Mark
      - name: italic
        type: boolean
        label: Italic
      - name: children
        type: expression
        label: Content (JSX)
  - label: Text
    tagName: Typography.Text
    category: Typography
    snippet: <Typography.Text>Some text content</Typography.Text>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: warning, value: "warning" }
          - { label: danger, value: "danger" }
      - name: strong
        type: boolean
        label: Bold
      - name: italic
        type: boolean
        label: Italic
      - name: underline
        type: boolean
        label: Underline
      - name: delete
        type: boolean
        label: Strikethrough
      - name: code
        type: boolean
        label: Code
      - name: keyboard
        type: boolean
        label: Keyboard
      - name: mark
        type: boolean
        label: Mark
      - name: copyable
        type: boolean
        label: Copyable
      - name: ellipsis
        type: boolean
        label: Ellipsis
      - name: children
        type: expression
        label: Content (JSX)
  - label: Paragraph
    tagName: Typography.Paragraph
    category: Typography
    snippet: <Typography.Paragraph>A paragraph of text content.</Typography.Paragraph>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: warning, value: "warning" }
          - { label: danger, value: "danger" }
      - name: strong
        type: boolean
        label: Bold
      - name: italic
        type: boolean
        label: Italic
      - name: copyable
        type: boolean
        label: Copyable
      - name: ellipsis
        type: boolean
        label: Ellipsis
      - name: children
        type: expression
        label: Content (JSX)
  - label: Link
    tagName: Typography.Link
    category: Typography
    snippet: <Typography.Link href="#">Link text</Typography.Link>
    props:
      - name: href
        type: string
        label: URL
      - name: type
        type: string
        label: Type
        options:
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: warning, value: "warning" }
          - { label: danger, value: "danger" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)

  # --- Buttons & Actions ---
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button type="primary">Button</Button>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: primary, value: "primary" }
          - { label: default, value: "default" }
          - { label: dashed, value: "dashed" }
          - { label: text, value: "text" }
          - { label: link, value: "link" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: dashed, value: "dashed" }
          - { label: solid, value: "solid" }
          - { label: filled, value: "filled" }
          - { label: text, value: "text" }
          - { label: link, value: "link" }
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: danger, value: "danger" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: default, value: "default" }
          - { label: circle, value: "circle" }
          - { label: round, value: "round" }
      - name: icon
        type: expression
        label: Icon
      - name: danger
        type: boolean
        label: Danger
      - name: ghost
        type: boolean
        label: Ghost
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: block
        type: boolean
        label: Block
      - name: children
        type: expression
        label: Button text
  - label: Float Button
    tagName: FloatButton
    category: Buttons
    snippet: <FloatButton description="Help" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circle, value: "circle" }
          - { label: square, value: "square" }
      - name: icon
        type: expression
        label: Icon
      - name: description
        type: string
        label: Description
      - name: tooltip
        type: string
        label: Tooltip
  - label: FloatButton.Group
    tagName: FloatButton.Group
    category: Buttons
    snippet: |
        <FloatButton.Group trigger="click">
          <FloatButton />
          <FloatButton />
        </FloatButton.Group>
    props:
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: click, value: "click" }
          - { label: hover, value: "hover" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circle, value: "circle" }
          - { label: square, value: "square" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dropdown
    tagName: Dropdown
    category: Buttons
    snippet: |
        <Dropdown menu={{ items: [
          { key: "1", label: "Item 1" },
          { key: "2", label: "Item 2" }
        ] }}>
          <Button>Hover me</Button>
        </Dropdown>
    props:
      - name: menu
        type: expression
        label: Menu
      - name: placement
        type: string
        label: Placement
        options:
          - { label: bottomLeft, value: "bottomLeft" }
          - { label: bottom, value: "bottom" }
          - { label: bottomRight, value: "bottomRight" }
          - { label: topLeft, value: "topLeft" }
          - { label: top, value: "top" }
          - { label: topRight, value: "topRight" }
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: hover, value: "hover" }
          - { label: click, value: "click" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dropdown.Button
    tagName: Dropdown.Button
    category: Buttons
    snippet: |
        <Dropdown.Button menu={{ items: [{ key: "1", label: "Item 1" }] }}>Actions</Dropdown.Button>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: primary, value: "primary" }
          - { label: default, value: "default" }
          - { label: dashed, value: "dashed" }
          - { label: text, value: "text" }
          - { label: link, value: "link" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: menu
        type: expression
        label: Menu
      - name: children
        type: expression
        label: Content (JSX)

  # --- Inputs & Forms ---
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter text..." />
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
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: borderless, value: "borderless" }
          - { label: underlined, value: "underlined" }
      - name: prefix
        type: expression
        label: Prefix
      - name: suffix
        type: expression
        label: Suffix
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
      - name: status
        type: string
        label: Status
        options:
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
  - label: TextArea
    tagName: Input.TextArea
    category: Forms
    snippet: <Input.TextArea placeholder="Enter text..." rows={4} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: rows
        type: number
        label: Rows
      - name: autoSize
        type: boolean
        label: Auto size
      - name: showCount
        type: boolean
        label: Show count
      - name: maxLength
        type: number
        label: Max length
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Search
    tagName: Input.Search
    category: Forms
    snippet: <Input.Search placeholder="Search..." enterButton />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: enterButton
        type: boolean
        label: Enter button
      - name: loading
        type: boolean
        label: Loading
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: allowClear
        type: boolean
        label: Allow clear
  - label: Password
    tagName: Input.Password
    category: Forms
    snippet: <Input.Password placeholder="Password" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: visibilityToggle
        type: boolean
        label: Visibility toggle
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Input OTP
    tagName: Input.OTP
    category: Forms
    snippet: <Input.OTP length={6} />
    props:
      - name: length
        type: number
        label: Length
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: borderless, value: "borderless" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Input Number
    tagName: InputNumber
    category: Forms
    snippet: <InputNumber min={1} max={10} defaultValue={3} />
    props:
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: value
        type: number
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: prefix
        type: string
        label: Prefix
      - name: addonAfter
        type: string
        label: Addon after
      - name: disabled
        type: boolean
        label: Disabled
  - label: Select
    tagName: Select
    category: Forms
    snippet: |
        <Select
          defaultValue="option1"
          style={{ width: 200 }}
          options={[
            { value: "option1", label: "Option 1" },
            { value: "option2", label: "Option 2" },
            { value: "option3", label: "Option 3" }
          ]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: mode
        type: string
        label: Mode
        options:
          - { label: multiple, value: "multiple" }
          - { label: tags, value: "tags" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: borderless, value: "borderless" }
          - { label: underlined, value: "underlined" }
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: showSearch
        type: boolean
        label: Show search
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: status
        type: string
        label: Status
        options:
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
      - name: options
        type: expression
        label: Options
  - label: Auto Complete
    tagName: AutoComplete
    category: Forms
    snippet: |
        <AutoComplete
          placeholder="Type to search"
          style={{ width: 240 }}
          options={[{ value: "Apple" }, { value: "Banana" }, { value: "Cherry" }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Cascader
    tagName: Cascader
    category: Forms
    snippet: |
        <Cascader
          placeholder="Please select"
          style={{ width: 240 }}
          options={[{ value: "a", label: "A", children: [{ value: "b", label: "B" }] }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: multiple
        type: boolean
        label: Multiple
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Tree Select
    tagName: TreeSelect
    category: Forms
    snippet: |
        <TreeSelect
          placeholder="Please select"
          style={{ width: 240 }}
          treeData={[{ value: "p", title: "Parent", children: [{ value: "c", title: "Child" }] }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: treeData
        type: expression
        label: Tree data
      - name: multiple
        type: boolean
        label: Multiple
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Mentions
    tagName: Mentions
    category: Forms
    snippet: |
        <Mentions
          placeholder="Type @ to mention"
          style={{ width: 240 }}
          options={[{ value: "afc163", label: "afc163" }, { value: "zombieJ", label: "zombieJ" }]}
        />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: rows
        type: number
        label: Rows
      - name: disabled
        type: boolean
        label: Disabled
  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox>Check me</Checkbox>
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: children
        type: expression
        label: Label
  - label: Checkbox.Group
    tagName: Checkbox.Group
    category: Forms
    snippet: <Checkbox.Group options={["Apple", "Pear", "Orange"]} defaultValue={["Apple"]} />
    props:
      - name: options
        type: expression
        label: Options
      - name: defaultValue
        type: expression
        label: Default value
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio>Radio</Radio>
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Label
  - label: Radio.Group
    tagName: Radio.Group
    category: Forms
    snippet: |
        <Radio.Group defaultValue="a" options={[{ label: "A", value: "a" }, { label: "B", value: "b" }, { label: "C", value: "c" }]} />
    props:
      - name: options
        type: expression
        label: Options
      - name: optionType
        type: string
        label: Option type
        options:
          - { label: default, value: "default" }
          - { label: button, value: "button" }
      - name: buttonStyle
        type: string
        label: Button style
        options:
          - { label: outline, value: "outline" }
          - { label: solid, value: "solid" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio.Button
    tagName: Radio.Button
    category: Forms
    snippet: |
        <Radio.Group defaultValue="a">
          <Radio.Button value="a">A</Radio.Button>
          <Radio.Button value="b">B</Radio.Button>
        </Radio.Group>
    props:
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch defaultChecked />
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: small, value: "small" }
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled
      - name: checkedChildren
        type: string
        label: Checked label
      - name: unCheckedChildren
        type: string
        label: Unchecked label
  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={30} />
    props:
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: range
        type: boolean
        label: Range
      - name: value
        type: number
        label: Value
      - name: marks
        type: expression
        label: Marks
      - name: vertical
        type: boolean
        label: Vertical
      - name: disabled
        type: boolean
        label: Disabled
  - label: Rate
    tagName: Rate
    category: Forms
    snippet: <Rate defaultValue={3} />
    props:
      - name: count
        type: number
        label: Count
      - name: value
        type: number
        label: Value
      - name: allowHalf
        type: boolean
        label: Allow half
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
      - name: character
        type: string
        label: Character
  - label: DatePicker
    tagName: DatePicker
    category: Forms
    snippet: |
        <DatePicker style={{ width: "100%" }} />
    props:
      - name: picker
        type: string
        label: Picker
        options:
          - { label: date, value: "date" }
          - { label: week, value: "week" }
          - { label: month, value: "month" }
          - { label: quarter, value: "quarter" }
          - { label: year, value: "year" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: format
        type: string
        label: Format
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: borderless, value: "borderless" }
  - label: Range Picker
    tagName: DatePicker.RangePicker
    category: Forms
    snippet: |
        <DatePicker.RangePicker style={{ width: "100%" }} />
    props:
      - name: picker
        type: string
        label: Picker
        options:
          - { label: date, value: "date" }
          - { label: week, value: "week" }
          - { label: month, value: "month" }
          - { label: quarter, value: "quarter" }
          - { label: year, value: "year" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Time Picker
    tagName: TimePicker
    category: Forms
    snippet: |
        <TimePicker style={{ width: "100%" }} />
    props:
      - name: format
        type: string
        label: Format
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: use12Hours
        type: boolean
        label: Use 12 hours
      - name: allowClear
        type: boolean
        label: Allow clear
      - name: disabled
        type: boolean
        label: Disabled
  - label: Color Picker
    tagName: ColorPicker
    category: Forms
    snippet: <ColorPicker defaultValue="#1677ff" showText />
    props:
      - name: value
        type: color
        label: Value
      - name: showText
        type: boolean
        label: Show text
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: allowClear
        type: boolean
        label: Allow clear
  - label: Upload
    tagName: Upload
    category: Forms
    snippet: |
        <Upload>
          <Button>Click to upload</Button>
        </Upload>
    props:
      - name: listType
        type: string
        label: List type
        options:
          - { label: text, value: "text" }
          - { label: picture, value: "picture" }
          - { label: picture-card, value: "picture-card" }
          - { label: picture-circle, value: "picture-circle" }
      - name: multiple
        type: boolean
        label: Multiple
      - name: maxCount
        type: number
        label: Max count
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Transfer
    tagName: Transfer
    category: Forms
    snippet: |
        <Transfer
          dataSource={[{ key: "1", title: "Item 1" }, { key: "2", title: "Item 2" }, { key: "3", title: "Item 3" }]}
          targetKeys={["1"]}
          render={(item) => item.title}
        />
    props:
      - name: dataSource
        type: expression
        label: Data source
      - name: titles
        type: expression
        label: Titles
      - name: showSearch
        type: boolean
        label: Show search
      - name: disabled
        type: boolean
        label: Disabled
  - label: Form
    tagName: Form
    category: Forms
    snippet: |
        <Form layout="vertical" style={{ maxWidth: 360 }}>
          <Form.Item label="Username" name="username">
            <Input placeholder="Enter username" />
          </Form.Item>
          <Form.Item label="Password" name="password">
            <Input.Password placeholder="Enter password" />
          </Form.Item>
          <Form.Item>
            <Button type="primary">Submit</Button>
          </Form.Item>
        </Form>
    props:
      - name: layout
        type: string
        label: Layout
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
          - { label: inline, value: "inline" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: labelCol
        type: expression
        label: Label col
      - name: wrapperCol
        type: expression
        label: Wrapper col
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Form.Item
    tagName: Form.Item
    category: Forms
    snippet: |
        <Form.Item label="Field" name="field">
          <Input placeholder="Enter value" />
        </Form.Item>
    props:
      - name: label
        type: string
        label: Label
      - name: name
        type: string
        label: Name
      - name: required
        type: boolean
        label: Required
      - name: help
        type: string
        label: Help
      - name: validateStatus
        type: string
        label: Validate status
        options:
          - { label: success, value: "success" }
          - { label: warning, value: "warning" }
          - { label: error, value: "error" }
          - { label: validating, value: "validating" }
      - name: children
        type: expression
        label: Content (JSX)

  # --- Data display ---
  - label: Table
    tagName: Table
    category: Data Display
    snippet: |
        <Table
          dataSource={[
            { key: "1", name: "Alice", age: 28 },
            { key: "2", name: "Bob", age: 32 }
          ]}
          columns={[
            { title: "Name", dataIndex: "name", key: "name" },
            { title: "Age", dataIndex: "age", key: "age" }
          ]}
          size="small"
        />
    props:
      - name: columns
        type: expression
        label: Columns
      - name: dataSource
        type: expression
        label: Data source
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: bordered
        type: boolean
        label: Bordered
      - name: loading
        type: boolean
        label: Loading
      - name: pagination
        type: expression
        label: Pagination
      - name: scroll
        type: expression
        label: Scroll
  - label: List
    tagName: List
    category: Data Display
    snippet: |
        <List
          bordered
          dataSource={["Racing car", "Japanese cars", "Slow cars"]}
          renderItem={(item) => <List.Item>{item}</List.Item>}
        />
    props:
      - name: itemLayout
        type: string
        label: Item layout
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: large, value: "large" }
          - { label: small, value: "small" }
      - name: bordered
        type: boolean
        label: Bordered
      - name: loading
        type: boolean
        label: Loading
      - name: dataSource
        type: expression
        label: Data source
      - name: renderItem
        type: expression
        label: Render item
  - label: List.Item
    tagName: List.Item
    category: Data Display
    snippet: |
        <List.Item>
          List item content
        </List.Item>
    props:
      - name: actions
        type: expression
        label: Actions
      - name: extra
        type: expression
        label: Extra
      - name: children
        type: expression
        label: Content (JSX)
  - label: Descriptions
    tagName: Descriptions
    category: Data Display
    snippet: |
        <Descriptions title="User info" bordered>
          <Descriptions.Item label="Name">Alice</Descriptions.Item>
          <Descriptions.Item label="Email">alice@example.com</Descriptions.Item>
          <Descriptions.Item label="Role">Admin</Descriptions.Item>
        </Descriptions>
    props:
      - name: title
        type: string
        label: Title
      - name: bordered
        type: boolean
        label: Bordered
      - name: column
        type: number
        label: Column
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: layout
        type: string
        label: Layout
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: items
        type: expression
        label: Items
  - label: Statistic
    tagName: Statistic
    category: Data Display
    snippet: <Statistic title="Active users" value={1128} />
    props:
      - name: title
        type: string
        label: Title
      - name: value
        type: number
        label: Value
      - name: precision
        type: number
        label: Precision
      - name: prefix
        type: expression
        label: Prefix
      - name: suffix
        type: string
        label: Suffix
      - name: loading
        type: boolean
        label: Loading
  - label: Statistic Timer
    tagName: Statistic.Timer
    category: Data Display
    snippet: <Statistic.Timer type="countdown" title="Countdown" value={Date.now() + 1000 * 60 * 60} />
    props:
      - name: title
        type: string
        label: Title
      - name: value
        type: number
        label: Value
      - name: format
        type: string
        label: Format
  - label: Tag
    tagName: Tag
    category: Data Display
    snippet: <Tag color="blue">Tag</Tag>
    props:
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: success, value: "success" }
          - { label: processing, value: "processing" }
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
          - { label: magenta, value: "magenta" }
          - { label: red, value: "red" }
          - { label: volcano, value: "volcano" }
          - { label: orange, value: "orange" }
          - { label: gold, value: "gold" }
          - { label: lime, value: "lime" }
          - { label: green, value: "green" }
          - { label: cyan, value: "cyan" }
          - { label: blue, value: "blue" }
          - { label: geekblue, value: "geekblue" }
          - { label: purple, value: "purple" }
      - name: closable
        type: boolean
        label: Closable
      - name: bordered
        type: boolean
        label: Bordered
      - name: icon
        type: expression
        label: Icon
      - name: children
        type: expression
        label: Label
  - label: Tag.CheckableTag
    tagName: Tag.CheckableTag
    category: Data Display
    snippet: <Tag.CheckableTag checked>Checkable</Tag.CheckableTag>
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: children
        type: expression
        label: Content (JSX)
  - label: Badge
    tagName: Badge
    category: Data Display
    snippet: |
        <Badge count={5}>
          <Avatar shape="square" size="large">U</Avatar>
        </Badge>
    props:
      - name: count
        type: number
        label: Count
      - name: color
        type: color
        label: Color
      - name: dot
        type: boolean
        label: Dot
      - name: status
        type: string
        label: Status
        options:
          - { label: success, value: "success" }
          - { label: processing, value: "processing" }
          - { label: default, value: "default" }
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
      - name: overflowCount
        type: number
        label: Overflow count
      - name: showZero
        type: boolean
        label: Show zero
      - name: children
        type: expression
        label: Content (JSX)
  - label: Badge.Ribbon
    tagName: Badge.Ribbon
    category: Data Display
    snippet: |
        <Badge.Ribbon text="New">
          <Card title="Card title">Content</Card>
        </Badge.Ribbon>
    props:
      - name: text
        type: string
        label: Text
      - name: color
        type: color
        label: Color
      - name: placement
        type: string
        label: Placement
        options:
          - { label: start, value: "start" }
          - { label: end, value: "end" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Avatar
    tagName: Avatar
    category: Data Display
    snippet: <Avatar size="large">AB</Avatar>
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: small, value: "small" }
          - { label: default, value: "default" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circle, value: "circle" }
          - { label: square, value: "square" }
      - name: src
        type: string
        label: Image URL
      - name: icon
        type: expression
        label: Icon
      - name: children
        type: expression
        label: Content (JSX)
  - label: Avatar.Group
    tagName: Avatar.Group
    category: Data Display
    snippet: |
        <Avatar.Group maxCount={3}>
          <Avatar>A</Avatar>
          <Avatar>B</Avatar>
          <Avatar>C</Avatar>
          <Avatar>D</Avatar>
        </Avatar.Group>
    props:
      - name: maxCount
        type: number
        label: Max count
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: small, value: "small" }
          - { label: default, value: "default" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Image
    tagName: Image
    category: Data Display
    snippet: <Image width={200} src="https://placehold.co/200" />
    props:
      - name: src
        type: string
        label: Source URL
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: preview
        type: boolean
        label: Preview
      - name: fallback
        type: string
        label: Fallback URL
  - label: Carousel
    tagName: Carousel
    category: Data Display
    snippet: |
        <Carousel autoplay>
          <div><h3 style={{ height: 120, color: "#fff", lineHeight: "120px", textAlign: "center", background: "#364d79" }}>1</h3></div>
          <div><h3 style={{ height: 120, color: "#fff", lineHeight: "120px", textAlign: "center", background: "#1677ff" }}>2</h3></div>
        </Carousel>
    props:
      - name: autoplay
        type: boolean
        label: Autoplay
      - name: dots
        type: boolean
        label: Dots
      - name: dotPosition
        type: string
        label: Dot position
        options:
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
          - { label: right, value: "right" }
      - name: effect
        type: string
        label: Effect
        options:
          - { label: scrollx, value: "scrollx" }
          - { label: fade, value: "fade" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Calendar
    tagName: Calendar
    category: Data Display
    snippet: <Calendar fullscreen={false} />
    props:
      - name: fullscreen
        type: boolean
        label: Fullscreen
      - name: mode
        type: string
        label: Mode
        options:
          - { label: month, value: "month" }
          - { label: year, value: "year" }
  - label: Timeline
    tagName: Timeline
    category: Data Display
    snippet: |
        <Timeline items={[
          { children: "Step 1: Created" },
          { children: "Step 2: In progress", color: "blue" },
          { children: "Step 3: Completed", color: "green" }
        ]} />
    props:
      - name: mode
        type: string
        label: Mode
        options:
          - { label: left, value: "left" }
          - { label: alternate, value: "alternate" }
          - { label: right, value: "right" }
      - name: pending
        type: boolean
        label: Pending
      - name: reverse
        type: boolean
        label: Reverse
      - name: items
        type: expression
        label: Items
  - label: Tree
    tagName: Tree
    category: Data Display
    snippet: |
        <Tree
          checkable
          defaultExpandedKeys={["0-0"]}
          treeData={[{ title: "Parent", key: "0-0", children: [{ title: "Child 1", key: "0-0-0" }, { title: "Child 2", key: "0-0-1" }] }]}
        />
    props:
      - name: treeData
        type: expression
        label: Tree data
      - name: checkable
        type: boolean
        label: Checkable
      - name: selectable
        type: boolean
        label: Selectable
      - name: showLine
        type: boolean
        label: Show line
      - name: draggable
        type: boolean
        label: Draggable
  - label: Directory Tree
    tagName: Tree.DirectoryTree
    category: Data Display
    snippet: |
        <Tree.DirectoryTree
          defaultExpandAll
          treeData={[{ title: "Folder", key: "0-0", children: [{ title: "File 1", key: "0-0-0", isLeaf: true }] }]}
        />
    props:
      - name: treeData
        type: expression
        label: Tree data
      - name: multiple
        type: boolean
        label: Multiple
      - name: defaultExpandAll
        type: boolean
        label: Default expand all
  - label: Tooltip
    tagName: Tooltip
    category: Data Display
    snippet: |
        <Tooltip title="Tooltip text">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: title
        type: string
        label: Title
      - name: placement
        type: string
        label: Placement
        options:
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
          - { label: right, value: "right" }
          - { label: topLeft, value: "topLeft" }
          - { label: topRight, value: "topRight" }
          - { label: bottomLeft, value: "bottomLeft" }
          - { label: bottomRight, value: "bottomRight" }
      - name: color
        type: color
        label: Color
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popover
    tagName: Popover
    category: Data Display
    snippet: |
        <Popover title="Title" content={<div>Popover content.</div>}>
          <Button>Click me</Button>
        </Popover>
    props:
      - name: title
        type: string
        label: Title
      - name: content
        type: expression
        label: Content
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: hover, value: "hover" }
          - { label: focus, value: "focus" }
          - { label: click, value: "click" }
      - name: placement
        type: string
        label: Placement
        options:
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
          - { label: right, value: "right" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: QR Code
    tagName: QRCode
    category: Data Display
    snippet: <QRCode value="https://statecraft.app" />
    props:
      - name: value
        type: string
        label: Value
      - name: size
        type: number
        label: Size
      - name: color
        type: color
        label: Color
      - name: bgColor
        type: color
        label: Background
      - name: errorLevel
        type: string
        label: Error level
        options:
          - { label: L, value: "L" }
          - { label: M, value: "M" }
          - { label: Q, value: "Q" }
          - { label: H, value: "H" }
      - name: icon
        type: string
        label: Icon URL
  - label: Segmented
    tagName: Segmented
    category: Data Display
    snippet: <Segmented options={["Daily", "Weekly", "Monthly"]} />
    props:
      - name: options
        type: expression
        label: Options
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: block
        type: boolean
        label: Block
      - name: disabled
        type: boolean
        label: Disabled
      - name: vertical
        type: boolean
        label: Vertical

  # --- Navigation ---
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
        <Tabs
          defaultActiveKey="1"
          items={[
            { key: "1", label: "Tab 1", children: "Content of Tab 1" },
            { key: "2", label: "Tab 2", children: "Content of Tab 2" },
            { key: "3", label: "Tab 3", children: "Content of Tab 3" }
          ]}
        />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: line, value: "line" }
          - { label: card, value: "card" }
          - { label: editable-card, value: "editable-card" }
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: middle, value: "middle" }
          - { label: small, value: "small" }
      - name: tabPosition
        type: string
        label: Tab position
        options:
          - { label: top, value: "top" }
          - { label: right, value: "right" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
      - name: centered
        type: boolean
        label: Centered
      - name: items
        type: expression
        label: Items
  - label: Steps
    tagName: Steps
    category: Navigation
    snippet: |
        <Steps
          current={1}
          items={[
            { title: "Done", description: "First step" },
            { title: "In progress", description: "Second step" },
            { title: "Waiting", description: "Third step" }
          ]}
        />
    props:
      - name: current
        type: number
        label: Current
      - name: direction
        type: string
        label: Direction
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: small, value: "small" }
      - name: status
        type: string
        label: Status
        options:
          - { label: wait, value: "wait" }
          - { label: process, value: "process" }
          - { label: finish, value: "finish" }
          - { label: error, value: "error" }
      - name: labelPlacement
        type: string
        label: Label placement
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: progressDot
        type: boolean
        label: Progress dot
      - name: items
        type: expression
        label: Items
  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
        <Menu
          mode="inline"
          style={{ width: 240 }}
          defaultSelectedKeys={["1"]}
          items={[
            { key: "1", label: "Navigation one" },
            { key: "2", label: "Navigation two" },
            { key: "sub", label: "Submenu", children: [{ key: "3", label: "Option 3" }] }
          ]}
        />
    props:
      - name: mode
        type: string
        label: Mode
        options:
          - { label: vertical, value: "vertical" }
          - { label: horizontal, value: "horizontal" }
          - { label: inline, value: "inline" }
      - name: theme
        type: string
        label: Theme
        options:
          - { label: light, value: "light" }
          - { label: dark, value: "dark" }
      - name: selectable
        type: boolean
        label: Selectable
      - name: inlineCollapsed
        type: boolean
        label: Inline collapsed
      - name: items
        type: expression
        label: Items
  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
        <Breadcrumb items={[{ title: "Home" }, { title: "Application" }, { title: "Current" }]} />
    props:
      - name: separator
        type: string
        label: Separator
      - name: items
        type: expression
        label: Items
  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination defaultCurrent={1} total={100} />
    props:
      - name: current
        type: number
        label: Current
      - name: total
        type: number
        label: Total
      - name: pageSize
        type: number
        label: Page size
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: small, value: "small" }
      - name: showSizeChanger
        type: boolean
        label: Show size changer
      - name: showQuickJumper
        type: boolean
        label: Show quick jumper
      - name: simple
        type: boolean
        label: Simple
  - label: Anchor
    tagName: Anchor
    category: Navigation
    snippet: |
        <Anchor items={[
          { key: "1", href: "#part-1", title: "Part 1" },
          { key: "2", href: "#part-2", title: "Part 2" }
        ]} />
    props:
      - name: affix
        type: boolean
        label: Affix
      - name: direction
        type: string
        label: Direction
        options:
          - { label: vertical, value: "vertical" }
          - { label: horizontal, value: "horizontal" }
      - name: items
        type: expression
        label: Items
  - label: Back Top
    tagName: FloatButton.BackTop
    category: Navigation
    snippet: <FloatButton.BackTop visibilityHeight={0} />
    props:
      - name: visibilityHeight
        type: number
        label: Visibility height
      - name: duration
        type: number
        label: Duration

  # --- Feedback & overlays ---
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert message="Info alert" type="info" showIcon />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: success, value: "success" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
          - { label: error, value: "error" }
      - name: message
        type: string
        label: Message
      - name: description
        type: string
        label: Description
      - name: showIcon
        type: boolean
        label: Show icon
      - name: closable
        type: boolean
        label: Closable
      - name: banner
        type: boolean
        label: Banner
      - name: action
        type: expression
        label: Action
  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress percent={50} />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: line, value: "line" }
          - { label: circle, value: "circle" }
          - { label: dashboard, value: "dashboard" }
      - name: percent
        type: number
        label: Percent (0-100)
      - name: status
        type: string
        label: Status
        options:
          - { label: success, value: "success" }
          - { label: exception, value: "exception" }
          - { label: normal, value: "normal" }
          - { label: active, value: "active" }
      - name: strokeColor
        type: color
        label: Stroke color
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: small, value: "small" }
      - name: showInfo
        type: boolean
        label: Show info
      - name: steps
        type: number
        label: Steps
  - label: Spin
    tagName: Spin
    category: Feedback
    snippet: |
        <Spin tip="Loading...">
          <div style={{ padding: "2rem", background: "rgba(255,255,255,0.05)", borderRadius: 4 }}>Content loading...</div>
        </Spin>
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: default, value: "default" }
          - { label: large, value: "large" }
      - name: spinning
        type: boolean
        label: Spinning
      - name: tip
        type: string
        label: Tip
      - name: percent
        type: number
        label: Percent
      - name: children
        type: expression
        label: Content (JSX)
  - label: Result
    tagName: Result
    category: Feedback
    snippet: |
        <Result
          status="success"
          title="Operation successful"
          subTitle="Your request has been processed."
          extra={<Button type="primary">Done</Button>}
        />
    props:
      - name: status
        type: string
        label: Status
        options:
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
          - { label: "404", value: "404" }
          - { label: "403", value: "403" }
          - { label: "500", value: "500" }
      - name: title
        type: string
        label: Title
      - name: subTitle
        type: string
        label: Subtitle
      - name: icon
        type: expression
        label: Icon
      - name: extra
        type: expression
        label: Extra
  - label: Empty
    tagName: Empty
    category: Feedback
    snippet: <Empty description="No data available" />
    props:
      - name: description
        type: string
        label: Description
      - name: image
        type: string
        label: Image URL
      - name: children
        type: expression
        label: Content (JSX)
  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton active />
    props:
      - name: active
        type: boolean
        label: Active
      - name: loading
        type: boolean
        label: Loading
      - name: avatar
        type: boolean
        label: Avatar
      - name: title
        type: boolean
        label: Title
      - name: paragraph
        type: expression
        label: Paragraph
      - name: round
        type: boolean
        label: Round
  - label: Skeleton.Button
    tagName: Skeleton.Button
    category: Feedback
    snippet: <Skeleton.Button active />
    props:
      - name: active
        type: boolean
        label: Active
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: small, value: "small" }
          - { label: default, value: "default" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circle, value: "circle" }
          - { label: square, value: "square" }
          - { label: round, value: "round" }
          - { label: default, value: "default" }
  - label: Skeleton.Avatar
    tagName: Skeleton.Avatar
    category: Feedback
    snippet: <Skeleton.Avatar active />
    props:
      - name: active
        type: boolean
        label: Active
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: small, value: "small" }
          - { label: default, value: "default" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circle, value: "circle" }
          - { label: square, value: "square" }
  - label: Skeleton.Input
    tagName: Skeleton.Input
    category: Feedback
    snippet: <Skeleton.Input active />
    props:
      - name: active
        type: boolean
        label: Active
      - name: size
        type: string
        label: Size
        options:
          - { label: large, value: "large" }
          - { label: small, value: "small" }
          - { label: default, value: "default" }
  - label: Skeleton.Image
    tagName: Skeleton.Image
    category: Feedback
    snippet: <Skeleton.Image active />
    props:
      - name: active
        type: boolean
        label: Active
  - label: Modal
    tagName: Modal
    category: Feedback
    snippet: |
        <Modal open title="Modal title" getContainer={false}>
          <p>Modal content goes here.</p>
        </Modal>
    props:
      - name: open
        type: boolean
        label: Open
      - name: title
        type: string
        label: Title
      - name: width
        type: number
        label: Width
      - name: centered
        type: boolean
        label: Centered
      - name: closable
        type: boolean
        label: Closable
      - name: maskClosable
        type: boolean
        label: Mask closable
      - name: footer
        type: expression
        label: Footer
      - name: children
        type: expression
        label: Content (JSX)
  - label: Drawer
    tagName: Drawer
    category: Feedback
    snippet: |
        <Drawer open title="Drawer title" placement="right" getContainer={false}>
          <p>Drawer content.</p>
        </Drawer>
    props:
      - name: open
        type: boolean
        label: Open
      - name: title
        type: string
        label: Title
      - name: placement
        type: string
        label: Placement
        options:
          - { label: top, value: "top" }
          - { label: right, value: "right" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: size
        type: string
        label: Size
        options:
          - { label: default, value: "default" }
          - { label: large, value: "large" }
      - name: closable
        type: boolean
        label: Closable
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popconfirm
    tagName: Popconfirm
    category: Feedback
    snippet: |
        <Popconfirm title="Delete this task?" okText="Yes" cancelText="No">
          <Button danger>Delete</Button>
        </Popconfirm>
    props:
      - name: title
        type: string
        label: Title
      - name: description
        type: string
        label: Description
      - name: okText
        type: string
        label: OK text
      - name: cancelText
        type: string
        label: Cancel text
      - name: placement
        type: string
        label: Placement
        options:
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
          - { label: left, value: "left" }
          - { label: right, value: "right" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tour
    tagName: Tour
    category: Feedback
    snippet: |
        <Tour open steps={[{ title: "Welcome", description: "This is a tour step." }]} />
    props:
      - name: open
        type: boolean
        label: Open
      - name: steps
        type: expression
        label: Steps
  - label: Watermark
    tagName: Watermark
    category: Feedback
    snippet: |
        <Watermark content="Statecraft">
          <div style={{ height: 160 }} />
        </Watermark>
    props:
      - name: content
        type: string
        label: Content
      - name: gap
        type: expression
        label: Gap
      - name: rotate
        type: number
        label: Rotate
      - name: children
        type: expression
        label: Content (JSX)
  - label: Affix
    tagName: Affix
    category: Feedback
    snippet: |
        <Affix offsetTop={0}>
          <Button>Affixed</Button>
        </Affix>
    props:
      - name: offsetTop
        type: number
        label: Offset top
      - name: offsetBottom
        type: number
        label: Offset bottom
      - name: children
        type: expression
        label: Content (JSX)
`;
