export const THEME_UI_YAML = `name: Theme UI
# Theme UI — constraint-based primitives driven by a theme object.
# Uses emotion for styling so we declare the emotion styleCache.
# Roster verified against the theme-ui package barrel at tag v0.17.2:
# packages/theme-ui/src/index.ts re-exports * from '@theme-ui/components'
# (packages/components/src/index.ts), giving the 35 renderable primitives
# below, plus the providers (ThemeUIProvider / ThemeProvider). Hooks, the
# 'css'/'get' helpers, 'jsx', 'Global', 'BaseStyles', 'useColorMode' and the
# type-only exports are intentionally left out of scope so they don't show up
# as broken pseudo-components in the palette.
source:
  npm: "theme-ui"
  version: "0.17.2"

# theme-ui's esm.sh build externalizes @emotion/react (a base host peer) and
# leaves several bare "@emotion/react/*" subpath imports the base importmap
# doesn't cover, so map them here. package.json uses ?module (served as a JS
# module, not raw JSON). jsx-runtime/jsx-dev-runtime do NOT re-externalize
# @emotion/react — doing so makes esm.sh reference a content-hashed internal
# chunk (emotion-element-*.browser.esm) that can't be mapped; inlining keeps
# them self-contained and loadable.
peers:
  - specifier: "@emotion/react/package.json"
    url: "https://esm.sh/@emotion/react@11.14.0/package.json?module"
  - specifier: "@emotion/react/jsx-runtime"
    url: "https://esm.sh/@emotion/react@11.14.0/jsx-runtime?external=react,react-dom"
  - specifier: "@emotion/react/jsx-dev-runtime"
    url: "https://esm.sh/@emotion/react@11.14.0/jsx-dev-runtime?external=react,react-dom"

scope:
  - ThemeUIProvider
  - Box
  - Flex
  - Grid
  - Container
  - AspectRatio
  - Card
  - Divider
  - Heading
  - Text
  - Paragraph
  - Link
  - NavLink
  - Button
  - IconButton
  - MenuButton
  - Close
  - Input
  - Textarea
  - Select
  - Radio
  - Checkbox
  - Switch
  - Slider
  - Label
  - Field
  - Alert
  - Message
  - Badge
  - Spinner
  - Progress
  - Donut
  - Image
  - Avatar
  - AspectImage
  - Embed

scopeNamespace: ThemeUI

styleCache:
  kind: emotion
  key: theme-ui

providers:
  - import: ThemeUIProvider
    props:
      theme:
        colors:
          text: "#000"
          background: "#fff"
          primary: "#33e"
          secondary: "#639"
          muted: "#f6f6f6"
        fonts:
          body: "system-ui, sans-serif"
          heading: "inherit"
          monospace: "Menlo, monospace"
        fontSizes: [12, 14, 16, 20, 24, 32, 48, 64, 96]
        space: [0, 4, 8, 16, 32, 64, 128, 256]

tokens:
  colors:
    Text: "#000"
    Background: "#fff"
    Primary: "#33e"
    Secondary: "#639"
    Muted: "#f6f6f6"

components:
  # --- Layout ---
  - label: Box
    tagName: Box
    category: Layout
    description: The most basic layout primitive. Renders a div with theme-aware style props and the sx prop.
    docsUrl: https://theme-ui.com/components/box
    snippet: |
      <Box p={3} bg="muted">
          Box
        </Box>
    props:
      - name: children
        type: expression
        label: Content
      - name: p
        type: token
        tokenKind: spacing
        label: Padding
      - name: m
        type: token
        tokenKind: spacing
        label: Margin
      - name: bg
        type: token
        tokenKind: color
        label: Background
      - name: color
        type: token
        tokenKind: color
        label: Color
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Flex
    tagName: Flex
    category: Layout
    description: A Box with display set to flex. Use sx for direction, gap and alignment.
    docsUrl: https://theme-ui.com/components/flex
    snippet: |
      <Flex sx={{ gap: 3, alignItems: 'center' }}>
          <Box>One</Box>
          <Box>Two</Box>
        </Flex>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Grid
    tagName: Grid
    category: Layout
    description: A responsive CSS grid layout. Use width (min child width) or columns, plus gap.
    docsUrl: https://theme-ui.com/components/grid
    snippet: |
      <Grid gap={2} columns={3}>
          <Box bg="muted">A</Box>
          <Box bg="muted">B</Box>
          <Box bg="muted">C</Box>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: columns
        type: expression
        label: Columns
      - name: width
        type: expression
        label: Min Child Width
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: sx
        type: expression
        label: SX

  - label: Container
    tagName: Container
    category: Layout
    description: A centered, max-width container for page content.
    docsUrl: https://theme-ui.com/components/container
    snippet: |
      <Container>
          Container content
        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Aspect Ratio
    tagName: AspectRatio
    category: Layout
    description: A fluid-width box that maintains a fixed aspect ratio.
    docsUrl: https://theme-ui.com/components/aspect-ratio
    snippet: |
      <AspectRatio ratio={16 / 9}>
          <Box bg="muted" sx={{ width: '100%', height: '100%' }} />
        </AspectRatio>
    props:
      - name: children
        type: expression
        label: Content
      - name: ratio
        type: expression
        label: Ratio
      - name: sx
        type: expression
        label: SX

  - label: Card
    tagName: Card
    category: Layout
    description: A surface for grouping related content, styled via the cards theme variant.
    docsUrl: https://theme-ui.com/components/card
    snippet: |
      <Card sx={{ maxWidth: 256, p: 3, borderRadius: 4, boxShadow: '0 0 8px rgba(0,0,0,0.125)' }}>
          Card content
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Divider
    tagName: Divider
    category: Layout
    description: A horizontal rule for separating content.
    docsUrl: https://theme-ui.com/components/divider
    snippet: <Divider />
    props:
      - name: sx
        type: expression
        label: SX

  # --- Typography ---
  - label: Heading
    tagName: Heading
    category: Typography
    description: A heading element styled from the theme. Use as to set the heading level.
    docsUrl: https://theme-ui.com/components/heading
    snippet: <Heading as="h2">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
        options:
          - { label: h1, value: h1 }
          - { label: h2, value: h2 }
          - { label: h3, value: h3 }
          - { label: h4, value: h4 }
          - { label: h5, value: h5 }
          - { label: h6, value: h6 }
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Text
    tagName: Text
    category: Typography
    description: An inline or block text primitive with theme-aware typographic styles.
    docsUrl: https://theme-ui.com/components/text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: as
        type: string
        label: As
      - name: variant
        type: string
        label: Variant
      - name: color
        type: token
        tokenKind: color
        label: Color
      - name: sx
        type: expression
        label: SX

  - label: Paragraph
    tagName: Paragraph
    category: Typography
    description: A paragraph element styled from the theme.
    docsUrl: https://theme-ui.com/components/paragraph
    snippet: <Paragraph>A paragraph of body copy.</Paragraph>
    props:
      - name: children
        type: expression
        label: Text
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Link
    tagName: Link
    category: Typography
    description: An anchor element styled from the theme.
    docsUrl: https://theme-ui.com/components/link
    snippet: <Link href="#">Link</Link>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Nav Link
    tagName: NavLink
    category: Typography
    description: An anchor styled for navigation, using the styles.navlink theme variant.
    docsUrl: https://theme-ui.com/components/nav-link
    snippet: <NavLink href="#">Nav Link</NavLink>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  # --- Buttons ---
  - label: Button
    tagName: Button
    category: Buttons
    description: A themed button. Switch styling with the variant prop.
    docsUrl: https://theme-ui.com/components/button
    snippet: <Button>Button</Button>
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
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Icon Button
    tagName: IconButton
    category: Buttons
    description: A square, transparent button intended to wrap an icon.
    docsUrl: https://theme-ui.com/components/icon-button
    snippet: |
      <IconButton aria-label="Settings">
          ⚙
        </IconButton>
    props:
      - name: children
        type: expression
        label: Icon
      - name: aria-label
        type: string
        label: Aria Label
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Menu Button
    tagName: MenuButton
    category: Buttons
    description: An icon button with a built-in hamburger menu glyph.
    docsUrl: https://theme-ui.com/components/menu-button
    snippet: <MenuButton aria-label="Toggle menu" />
    props:
      - name: aria-label
        type: string
        label: Aria Label
      - name: sx
        type: expression
        label: SX

  - label: Close
    tagName: Close
    category: Buttons
    description: An icon button with a built-in close (×) glyph.
    docsUrl: https://theme-ui.com/components/close
    snippet: <Close aria-label="Close" />
    props:
      - name: aria-label
        type: string
        label: Aria Label
      - name: sx
        type: expression
        label: SX

  # --- Forms ---
  - label: Input
    tagName: Input
    category: Forms
    description: A themed text input.
    docsUrl: https://theme-ui.com/components/input
    snippet: <Input placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Textarea
    tagName: Textarea
    category: Forms
    description: A themed multi-line text input.
    docsUrl: https://theme-ui.com/components/textarea
    snippet: <Textarea rows={4} placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: rows
        type: number
        label: Rows
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Select
    tagName: Select
    category: Forms
    description: A themed select dropdown.
    docsUrl: https://theme-ui.com/components/select
    snippet: |
      <Select defaultValue="a">
          <option value="a">Option A</option>
          <option value="b">Option B</option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: defaultValue
        type: string
        label: Default Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Radio
    tagName: Radio
    category: Forms
    description: A themed radio input. Pair with a Label.
    docsUrl: https://theme-ui.com/components/radio
    snippet: |
      <Label>
          <Radio name="choice" defaultChecked /> Option
        </Label>
    props:
      - name: name
        type: string
        label: Name
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    description: A themed checkbox input. Pair with a Label.
    docsUrl: https://theme-ui.com/components/checkbox
    snippet: |
      <Label>
          <Checkbox defaultChecked /> Accept terms
        </Label>
    props:
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Switch
    tagName: Switch
    category: Forms
    description: A toggle switch styled from the theme.
    docsUrl: https://theme-ui.com/components/switch
    snippet: <Switch label="Enable" defaultChecked />
    props:
      - name: label
        type: string
        label: Label
      - name: defaultChecked
        type: boolean
        label: Default Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Slider
    tagName: Slider
    category: Forms
    description: A themed range slider input.
    docsUrl: https://theme-ui.com/components/slider
    snippet: <Slider defaultValue={50} min={0} max={100} />
    props:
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
      - name: disabled
        type: boolean
        label: Disabled
      - name: sx
        type: expression
        label: SX

  - label: Label
    tagName: Label
    category: Forms
    description: A form label styled from the theme.
    docsUrl: https://theme-ui.com/components/label
    snippet: <Label htmlFor="email">Email</Label>
    props:
      - name: children
        type: expression
        label: Content
      - name: htmlFor
        type: string
        label: For
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Field
    tagName: Field
    category: Forms
    description: A combined Label and Input. The label prop sets the label text; name wires up for/id/name.
    docsUrl: https://theme-ui.com/components/field
    snippet: <Field label="Email" name="email" placeholder="you@example.com" />
    props:
      - name: label
        type: string
        label: Label
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: type
        type: string
        label: Type
      - name: sx
        type: expression
        label: SX

  # --- Feedback ---
  - label: Alert
    tagName: Alert
    category: Feedback
    description: A prominent message box, styled via the alerts theme variant.
    docsUrl: https://theme-ui.com/components/alert
    snippet: <Alert>A short, important message.</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Message
    tagName: Message
    category: Feedback
    description: A callout box with a colored left border for inline notes.
    docsUrl: https://theme-ui.com/components/message
    snippet: <Message>A subtle, inline message.</Message>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Badge
    tagName: Badge
    category: Feedback
    description: A small label for counts or status, styled via the badges theme variant.
    docsUrl: https://theme-ui.com/components/badge
    snippet: <Badge>badge</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Spinner
    tagName: Spinner
    category: Feedback
    description: An animated loading spinner.
    docsUrl: https://theme-ui.com/components/spinner
    snippet: <Spinner />
    props:
      - name: size
        type: number
        label: Size
      - name: strokeWidth
        type: number
        label: Stroke Width
      - name: sx
        type: expression
        label: SX

  - label: Progress
    tagName: Progress
    category: Feedback
    description: A horizontal progress bar.
    docsUrl: https://theme-ui.com/components/progress
    snippet: <Progress max={100} value={65} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: sx
        type: expression
        label: SX

  - label: Donut
    tagName: Donut
    category: Feedback
    description: A circular, donut-style progress indicator.
    docsUrl: https://theme-ui.com/components/donut
    snippet: <Donut value={0.6} />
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
      - name: size
        type: number
        label: Size
      - name: strokeWidth
        type: number
        label: Stroke Width
      - name: sx
        type: expression
        label: SX

  # --- Media ---
  - label: Image
    tagName: Image
    category: Media
    description: An img element styled from the theme.
    docsUrl: https://theme-ui.com/components/image
    snippet: <Image src="https://via.placeholder.com/300x200" alt="Placeholder" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt Text
      - name: variant
        type: string
        label: Variant
      - name: sx
        type: expression
        label: SX

  - label: Avatar
    tagName: Avatar
    category: Media
    description: A rounded image for user avatars.
    docsUrl: https://theme-ui.com/components/avatar
    snippet: <Avatar src="https://i.pravatar.cc/48" alt="User" />
    props:
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt Text
      - name: size
        type: number
        label: Size
      - name: sx
        type: expression
        label: SX

  - label: Aspect Image
    tagName: AspectImage
    category: Media
    description: An image constrained to a fixed aspect ratio.
    docsUrl: https://theme-ui.com/components/aspect-image
    snippet: <AspectImage ratio={16 / 9} src="https://via.placeholder.com/640x360" alt="Placeholder" />
    props:
      - name: ratio
        type: expression
        label: Ratio
      - name: src
        type: string
        label: Source
      - name: alt
        type: string
        label: Alt Text
      - name: sx
        type: expression
        label: SX

  - label: Embed
    tagName: Embed
    category: Media
    description: A responsive iframe for embedding video and other content.
    docsUrl: https://theme-ui.com/components/embed
    snippet: <Embed src="https://www.youtube.com/embed/dQw4w9WgXcQ" />
    props:
      - name: src
        type: string
        label: Source
      - name: ratio
        type: expression
        label: Ratio
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: sx
        type: expression
        label: SX
`;
