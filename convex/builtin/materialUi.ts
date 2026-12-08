export const MATERIAL_UI_YAML = `name: Material UI
# Self-contained: @mui/material is loaded from esm.sh at runtime, the dark
# theme is built via \`createTheme(...)\` in YAML (see $factory below),
# CssBaseline is rendered as a sibling of children inside ThemeProvider, and
# emotion is used as the runtime style cache.
source:
  npm: "@mui/material"
  version: "7.3.9"

# Binds the entire @mui/material module to \`MUI\` in scope so JSX can use
# \`<MUI.Box>\`, \`<MUI.Typography>\` without listing every path below.
scopeNamespace: MUI

scope:
  - Box
  - Stack
  - Container
  - Grid
  - ImageList
  - ImageListItem
  - Card
  - CardHeader
  - CardMedia
  - CardContent
  - CardActions
  - CardActionArea
  - Paper
  - Accordion
  - AccordionSummary
  - AccordionDetails
  - AccordionActions
  - Modal
  - Backdrop
  - Typography
  - Link
  - Button
  - IconButton
  - Fab
  - ButtonGroup
  - ToggleButton
  - ToggleButtonGroup
  - SpeedDial
  - SpeedDialAction
  - SpeedDialIcon
  - TextField
  - Input
  - InputBase
  - OutlinedInput
  - FilledInput
  - InputLabel
  - InputAdornment
  - FormControl
  - FormLabel
  - FormGroup
  - FormControlLabel
  - FormHelperText
  - Checkbox
  - Switch
  - Slider
  - Radio
  - RadioGroup
  - Select
  - MenuItem
  - NativeSelect
  - Autocomplete
  - Rating
  - TextareaAutosize
  - Avatar
  - AvatarGroup
  - Badge
  - Chip
  - Divider
  - List
  - ListItem
  - ListItemButton
  - ListItemText
  - ListItemIcon
  - ListItemAvatar
  - ListSubheader
  - Table
  - TableContainer
  - TableHead
  - TableBody
  - TableFooter
  - TableRow
  - TableCell
  - TablePagination
  - TableSortLabel
  - Tooltip
  - Icon
  - SvgIcon
  - Tabs
  - Tab
  - Breadcrumbs
  - BottomNavigation
  - BottomNavigationAction
  - Drawer
  - AppBar
  - Toolbar
  - Menu
  - MenuList
  - Pagination
  - PaginationItem
  - Stepper
  - Step
  - StepLabel
  - StepContent
  - StepButton
  - MobileStepper
  - Alert
  - AlertTitle
  - Snackbar
  - Dialog
  - DialogTitle
  - DialogContent
  - DialogContentText
  - DialogActions
  - Popover
  - Popper
  - LinearProgress
  - CircularProgress
  - Skeleton
  - Collapse
  - Fade
  - Grow
  - Slide
  - Zoom
  - ThemeProvider
  - CssBaseline

providers:
  - import: ThemeProvider
    # \`$factory\` calls mod.createTheme(...$args) at resolve time. The
    # returned theme object is passed as the \`theme\` prop.
    props:
      theme:
        $factory: createTheme
        $args:
          - palette:
              mode: dark
              primary: { main: "#90caf9" }
              secondary: { main: "#f48fb1" }
            typography:
              fontFamily: "'Roboto', 'Helvetica Neue', Arial, sans-serif"
    # CssBaseline applies MUI's preflight/reset into the iframe head via
    # emotion. It must live inside ThemeProvider so it picks up the theme;
    # \`siblings\` renders it before the wrapped children.
    siblings:
      - import: CssBaseline

# MUI styles via emotion. Declaring the engine externalises it so the bundle
# shares one pinned emotion instance through the iframe importmap.
styleCache:
  kind: emotion

globalCss: |
  body {
    padding: 16px;
    min-height: 100%;
    background-color: #121212;
  }

tokens:
  colors:
    Primary: "#90caf9"
    Secondary: "#f48fb1"
    Error: "#d32f2f"
    Warning: "#ed6c02"
    Info: "#0288d1"
    Success: "#2e7d32"
    Text Primary: "#ffffff"
    Text Secondary: "#b0b0b0"
  spacing:
    "0.5": "4px"
    "1": "8px"
    "2": "16px"
    "3": "24px"
    "4": "32px"
    "5": "40px"
    "6": "48px"
    "8": "64px"
  radii:
    None: "0"
    Small: "2px"
    Default: "4px"
    Large: "8px"
    Pill: "9999px"

components:
  # --- Layout & Containers ---
  - label: Box
    tagName: Box
    category: Containers
    snippet: |
        <Box sx={{ display: "flex", flexDirection: "column", gap: 2 }}>

        </Box>
    props:
      - name: sx
        type: expression
        label: sx (style)
      - name: component
        type: string
        label: Component
      - name: children
        type: expression
        label: Content (JSX)
  - label: Stack
    tagName: Stack
    category: Containers
    snippet: |
        <Stack spacing={2} direction="column">

        </Stack>
    props:
      - name: direction
        type: string
        label: Direction
        iconOptions:
          - { value: "row", iconKey: arrow-right, title: Row }
          - { value: "column", iconKey: arrow-down, title: Column }
      - name: spacing
        type: number
        label: Spacing (0-10)
      - name: alignItems
        type: string
        label: Align items
        iconOptions:
          - { value: "flex-start", iconKey: align-top, title: Start }
          - { value: "center", iconKey: align-center-v, title: Center }
          - { value: "flex-end", iconKey: align-bottom, title: End }
          - { value: "stretch", iconKey: stretch-v, title: Stretch }
      - name: justifyContent
        type: string
        label: Justify
        options:
          - { label: flex-start, value: "flex-start" }
          - { label: center, value: "center" }
          - { label: flex-end, value: "flex-end" }
          - { label: space-between, value: "space-between" }
      - name: divider
        type: expression
        label: Divider
      - name: children
        type: expression
        label: Content (JSX)
  - label: Container
    tagName: Container
    category: Containers
    snippet: |
        <Container maxWidth="sm">

        </Container>
    props:
      - name: maxWidth
        type: string
        label: Max width
        options:
          - { label: xs, value: "xs" }
          - { label: sm, value: "sm" }
          - { label: md, value: "md" }
          - { label: lg, value: "lg" }
          - { label: xl, value: "xl" }
      - name: disableGutters
        type: boolean
        label: Disable gutters
      - name: children
        type: expression
        label: Content (JSX)
  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
        <Grid container spacing={2}>
          <Grid size={6}><Paper sx={{ p: 2 }}>1</Paper></Grid>
          <Grid size={6}><Paper sx={{ p: 2 }}>2</Paper></Grid>
        </Grid>
    props:
      - name: container
        type: boolean
        label: Container
      - name: size
        type: expression
        label: Size
      - name: spacing
        type: number
        label: Spacing
      - name: columns
        type: number
        label: Columns
      - name: children
        type: expression
        label: Content (JSX)
  - label: Image List
    tagName: ImageList
    category: Containers
    snippet: |
        <ImageList cols={3} rowHeight={120} gap={8}>
          <ImageListItem>
            <img src="https://placehold.co/200" alt="" />
          </ImageListItem>
        </ImageList>
    props:
      - name: cols
        type: number
        label: Columns
      - name: rowHeight
        type: number
        label: Row height
      - name: gap
        type: number
        label: Gap
      - name: variant
        type: string
        label: Variant
        options:
          - { label: standard, value: "standard" }
          - { label: quilted, value: "quilted" }
          - { label: masonry, value: "masonry" }
          - { label: woven, value: "woven" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: ImageListItem
    tagName: ImageListItem
    category: Containers
    snippet: |
        <ImageListItem cols={1} rows={1}>
          <img src="https://placehold.co/200" alt="" />
        </ImageListItem>
    props:
      - name: cols
        type: number
        label: Columns
      - name: rows
        type: number
        label: Rows
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
        <Card>
          <CardContent>
            <Typography variant="h6">Card title</Typography>
            <Typography variant="body2" color="text.secondary">Card content.</Typography>
          </CardContent>
          <CardActions>
            <Button size="small">Action</Button>
          </CardActions>
        </Card>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: elevation, value: "elevation" }
          - { label: outlined, value: "outlined" }
      - name: raised
        type: boolean
        label: Raised
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Header
    tagName: CardHeader
    category: Containers
    snippet: <CardHeader title="Title" subheader="Subheader" />
    props:
      - name: title
        type: string
        label: Title
      - name: subheader
        type: string
        label: Subheader
      - name: avatar
        type: expression
        label: Avatar
      - name: action
        type: expression
        label: Action
  - label: Card Media
    tagName: CardMedia
    category: Containers
    snippet: <CardMedia component="img" height={140} image="https://placehold.co/600x140" />
    props:
      - name: component
        type: string
        label: Component
        options:
          - { label: img, value: "img" }
          - { label: video, value: "video" }
      - name: image
        type: string
        label: Image URL
      - name: height
        type: number
        label: Height
  - label: Card Content
    tagName: CardContent
    category: Containers
    snippet: |
        <CardContent>

        </CardContent>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Actions
    tagName: CardActions
    category: Containers
    snippet: |
        <CardActions>
          <Button size="small">Action</Button>
        </CardActions>
    props:
      - name: disableSpacing
        type: boolean
        label: Disable spacing
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Action Area
    tagName: CardActionArea
    category: Containers
    snippet: |
        <CardActionArea>

        </CardActionArea>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Paper
    tagName: Paper
    category: Containers
    snippet: |
        <Paper elevation={2} sx={{ p: 2 }}>

        </Paper>
    props:
      - name: elevation
        type: number
        label: Elevation (0-24)
      - name: variant
        type: string
        label: Variant
        options:
          - { label: elevation, value: "elevation" }
          - { label: outlined, value: "outlined" }
      - name: square
        type: boolean
        label: Square
      - name: children
        type: expression
        label: Content (JSX)
  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
        <Accordion>
          <AccordionSummary expandIcon={<span>+</span>}>Section title</AccordionSummary>
          <AccordionDetails>
            <Typography>Section content.</Typography>
          </AccordionDetails>
        </Accordion>
    props:
      - name: defaultExpanded
        type: boolean
        label: Default expanded
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Accordion Summary
    tagName: AccordionSummary
    category: Containers
    snippet: <AccordionSummary expandIcon={<span>+</span>}>Section title</AccordionSummary>
    props:
      - name: expandIcon
        type: expression
        label: Expand icon
      - name: children
        type: expression
        label: Content (JSX)
  - label: Accordion Details
    tagName: AccordionDetails
    category: Containers
    snippet: |
        <AccordionDetails>

        </AccordionDetails>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Accordion Actions
    tagName: AccordionActions
    category: Containers
    snippet: |
        <AccordionActions>
          <Button size="small">Save</Button>
        </AccordionActions>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Modal
    tagName: Modal
    category: Containers
    snippet: |
        <Modal open>
          <Box sx={{ position: "absolute", top: "50%", left: "50%", transform: "translate(-50%, -50%)", width: 400, bgcolor: "background.paper", p: 4 }}>
            <Typography variant="h6">Modal title</Typography>
          </Box>
        </Modal>
    props:
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content (JSX)
  - label: Backdrop
    tagName: Backdrop
    category: Containers
    snippet: |
        <Backdrop open sx={{ position: "relative", height: 160 }}>
          <CircularProgress color="inherit" />
        </Backdrop>
    props:
      - name: open
        type: boolean
        label: Open
      - name: invisible
        type: boolean
        label: Invisible
      - name: children
        type: expression
        label: Content (JSX)

  # --- Typography ---
  - label: Typography
    tagName: Typography
    category: Typography
    snippet: <Typography variant="body1">Text content</Typography>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: h1, value: "h1" }
          - { label: h2, value: "h2" }
          - { label: h3, value: "h3" }
          - { label: h4, value: "h4" }
          - { label: h5, value: "h5" }
          - { label: h6, value: "h6" }
          - { label: subtitle1, value: "subtitle1" }
          - { label: subtitle2, value: "subtitle2" }
          - { label: body1, value: "body1" }
          - { label: body2, value: "body2" }
          - { label: caption, value: "caption" }
          - { label: overline, value: "overline" }
          - { label: button, value: "button" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: textPrimary, value: "textPrimary" }
          - { label: textSecondary, value: "textSecondary" }
          - { label: error, value: "error" }
      - name: align
        type: string
        label: Align
        options:
          - { label: left, value: "left" }
          - { label: center, value: "center" }
          - { label: right, value: "right" }
          - { label: justify, value: "justify" }
      - name: gutterBottom
        type: boolean
        label: Gutter bottom
      - name: noWrap
        type: boolean
        label: No wrap
      - name: children
        type: expression
        label: Content (JSX)
  - label: Link
    tagName: Link
    category: Typography
    snippet: <Link href="#" underline="hover">Link text</Link>
    props:
      - name: href
        type: string
        label: URL
      - name: underline
        type: string
        label: Underline
        options:
          - { label: "none", value: "none" }
          - { label: hover, value: "hover" }
          - { label: always, value: "always" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: inherit, value: "inherit" }
      - name: variant
        type: string
        label: Variant
      - name: children
        type: expression
        label: Content (JSX)

  # --- Buttons & Actions ---
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button variant="contained">Button</Button>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: text, value: "text" }
          - { label: contained, value: "contained" }
          - { label: outlined, value: "outlined" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: startIcon
        type: expression
        label: Start icon
      - name: endIcon
        type: expression
        label: End icon
      - name: disabled
        type: boolean
        label: Disabled
      - name: fullWidth
        type: boolean
        label: Full width
      - name: children
        type: expression
        label: Button text
  - label: Icon Button
    tagName: IconButton
    category: Buttons
    snippet: |
        <IconButton color="primary">
          <span>+</span>
        </IconButton>
    props:
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: edge
        type: string
        label: Edge
        options:
          - { label: start, value: "start" }
          - { label: end, value: "end" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Icon
  - label: Fab
    tagName: Fab
    category: Buttons
    snippet: |
        <Fab color="primary" size="small">
          <span>+</span>
        </Fab>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: circular, value: "circular" }
          - { label: extended, value: "extended" }
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Button Group
    tagName: ButtonGroup
    category: Buttons
    snippet: |
        <ButtonGroup variant="outlined">
          <Button>One</Button>
          <Button>Two</Button>
          <Button>Three</Button>
        </ButtonGroup>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: text, value: "text" }
          - { label: contained, value: "contained" }
          - { label: outlined, value: "outlined" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Toggle Button
    tagName: ToggleButton
    category: Buttons
    snippet: <ToggleButton value="bold" selected>Bold</ToggleButton>
    props:
      - name: value
        type: string
        label: Value
      - name: selected
        type: boolean
        label: Selected
      - name: color
        type: string
        label: Color
        options:
          - { label: standard, value: "standard" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Toggle Button Group
    tagName: ToggleButtonGroup
    category: Buttons
    snippet: |
        <ToggleButtonGroup value="left" exclusive>
          <ToggleButton value="left">Left</ToggleButton>
          <ToggleButton value="center">Center</ToggleButton>
          <ToggleButton value="right">Right</ToggleButton>
        </ToggleButtonGroup>
    props:
      - name: value
        type: expression
        label: Value
      - name: exclusive
        type: boolean
        label: Exclusive
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Speed Dial
    tagName: SpeedDial
    category: Buttons
    snippet: |
        <SpeedDial ariaLabel="Actions" open icon={<span>+</span>} sx={{ position: "relative" }}>
          <SpeedDialAction icon={<span>C</span>} tooltipTitle="Copy" />
          <SpeedDialAction icon={<span>S</span>} tooltipTitle="Save" />
        </SpeedDial>
    props:
      - name: ariaLabel
        type: string
        label: Aria label
      - name: direction
        type: string
        label: Direction
        options:
          - { label: up, value: "up" }
          - { label: down, value: "down" }
          - { label: left, value: "left" }
          - { label: right, value: "right" }
      - name: icon
        type: expression
        label: Icon
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content (JSX)
  - label: Speed Dial Action
    tagName: SpeedDialAction
    category: Buttons
    snippet: <SpeedDialAction icon={<span>S</span>} tooltipTitle="Save" />
    props:
      - name: icon
        type: expression
        label: Icon
      - name: tooltipTitle
        type: string
        label: Tooltip title

  # --- Inputs & Forms ---
  - label: TextField
    tagName: TextField
    category: Forms
    snippet: <TextField label="Label" variant="outlined" fullWidth />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: standard, value: "standard" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: type
        type: string
        label: Type
        options:
          - { label: text, value: "text" }
          - { label: password, value: "password" }
          - { label: email, value: "email" }
          - { label: number, value: "number" }
          - { label: search, value: "search" }
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: helperText
        type: string
        label: Helper text
      - name: error
        type: boolean
        label: Error
      - name: disabled
        type: boolean
        label: Disabled
      - name: required
        type: boolean
        label: Required
      - name: fullWidth
        type: boolean
        label: Full width
      - name: multiline
        type: boolean
        label: Multiline
      - name: rows
        type: number
        label: Rows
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
      - name: disabled
        type: boolean
        label: Disabled
      - name: fullWidth
        type: boolean
        label: Full width
  - label: Outlined Input
    tagName: OutlinedInput
    category: Forms
    snippet: <OutlinedInput placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: startAdornment
        type: expression
        label: Start adornment
      - name: endAdornment
        type: expression
        label: End adornment
      - name: disabled
        type: boolean
        label: Disabled
  - label: Filled Input
    tagName: FilledInput
    category: Forms
    snippet: <FilledInput placeholder="Enter text..." />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
  - label: Input Label
    tagName: InputLabel
    category: Forms
    snippet: <InputLabel>Label</InputLabel>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Form Control
    tagName: FormControl
    category: Forms
    snippet: |
        <FormControl fullWidth>

        </FormControl>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: standard, value: "standard" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: fullWidth
        type: boolean
        label: Full width
      - name: error
        type: boolean
        label: Error
      - name: children
        type: expression
        label: Content (JSX)
  - label: Form Label
    tagName: FormLabel
    category: Forms
    snippet: <FormLabel>Label</FormLabel>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Form Group
    tagName: FormGroup
    category: Forms
    snippet: |
        <FormGroup>
          <FormControlLabel control={<Checkbox defaultChecked />} label="Option 1" />
          <FormControlLabel control={<Checkbox />} label="Option 2" />
        </FormGroup>
    props:
      - name: row
        type: boolean
        label: Row
      - name: children
        type: expression
        label: Content (JSX)
  - label: Form Control Label
    tagName: FormControlLabel
    category: Forms
    snippet: <FormControlLabel control={<Checkbox defaultChecked />} label="Check me" />
    props:
      - name: label
        type: string
        label: Label
      - name: control
        type: expression
        label: Control
      - name: labelPlacement
        type: string
        label: Label placement
        options:
          - { label: end, value: "end" }
          - { label: start, value: "start" }
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
  - label: Form Helper Text
    tagName: FormHelperText
    category: Forms
    snippet: <FormHelperText>Helper text</FormHelperText>
    props:
      - name: error
        type: boolean
        label: Error
      - name: children
        type: expression
        label: Content (JSX)
  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <FormControlLabel control={<Checkbox defaultChecked />} label="Check me" />
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: indeterminate
        type: boolean
        label: Indeterminate
  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <FormControlLabel control={<Switch defaultChecked />} label="Toggle" />
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={50} valueLabelDisplay="auto" />
    props:
      - name: defaultValue
        type: expression
        label: Default value
      - name: min
        type: number
        label: Min
      - name: max
        type: number
        label: Max
      - name: step
        type: number
        label: Step
      - name: marks
        type: boolean
        label: Marks
      - name: valueLabelDisplay
        type: string
        label: Value label
        options:
          - { label: auto, value: "auto" }
          - { label: "on", value: "on" }
          - { label: "off", value: "off" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <FormControlLabel value="a" control={<Radio />} label="Option A" />
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio Group
    tagName: RadioGroup
    category: Forms
    snippet: |
        <FormControl>
          <FormLabel>Choice</FormLabel>
          <RadioGroup defaultValue="a">
            <FormControlLabel value="a" control={<Radio />} label="Option A" />
            <FormControlLabel value="b" control={<Radio />} label="Option B" />
          </RadioGroup>
        </FormControl>
    props:
      - name: defaultValue
        type: string
        label: Default value
      - name: row
        type: boolean
        label: Row
      - name: children
        type: expression
        label: Content (JSX)
  - label: Select
    tagName: Select
    category: Forms
    snippet: |
        <FormControl fullWidth>
          <InputLabel>Label</InputLabel>
          <Select label="Label" defaultValue="one">
            <MenuItem value="one">Option 1</MenuItem>
            <MenuItem value="two">Option 2</MenuItem>
          </Select>
        </FormControl>
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: outlined, value: "outlined" }
          - { label: filled, value: "filled" }
          - { label: standard, value: "standard" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: defaultValue
        type: string
        label: Value
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Menu Item
    tagName: MenuItem
    category: Forms
    snippet: <MenuItem value="one">Option 1</MenuItem>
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
  - label: Native Select
    tagName: NativeSelect
    category: Forms
    snippet: |
        <NativeSelect defaultValue="one">
          <option value="one">Option 1</option>
          <option value="two">Option 2</option>
        </NativeSelect>
    props:
      - name: defaultValue
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: |
        <Autocomplete
          options={["Option 1", "Option 2", "Option 3"]}
          sx={{ width: 280 }}
          renderInput={(params) => <TextField {...params} label="Search" />}
        />
    props:
      - name: options
        type: expression
        label: Options
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled
      - name: freeSolo
        type: boolean
        label: Free solo
  - label: Rating
    tagName: Rating
    category: Forms
    snippet: <Rating defaultValue={3} />
    props:
      - name: defaultValue
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: precision
        type: number
        label: Precision
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: readOnly
        type: boolean
        label: Read only
  - label: Textarea Autosize
    tagName: TextareaAutosize
    category: Forms
    snippet: |
        <TextareaAutosize minRows={3} placeholder="Enter text..." style={{ width: 280 }} />
    props:
      - name: minRows
        type: number
        label: Min rows
      - name: maxRows
        type: number
        label: Max rows
      - name: placeholder
        type: string
        label: Placeholder

  # --- Data display ---
  - label: Avatar
    tagName: Avatar
    category: Data Display
    snippet: <Avatar>AB</Avatar>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: circular, value: "circular" }
          - { label: rounded, value: "rounded" }
          - { label: square, value: "square" }
      - name: src
        type: string
        label: Image URL
      - name: alt
        type: string
        label: Alt text
      - name: children
        type: expression
        label: Content (JSX)
  - label: Avatar Group
    tagName: AvatarGroup
    category: Data Display
    snippet: |
        <AvatarGroup max={4}>
          <Avatar>A</Avatar>
          <Avatar>B</Avatar>
          <Avatar>C</Avatar>
        </AvatarGroup>
    props:
      - name: max
        type: number
        label: Max
      - name: spacing
        type: string
        label: Spacing
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Badge
    tagName: Badge
    category: Data Display
    snippet: |
        <Badge badgeContent={4} color="primary">
          <Avatar>U</Avatar>
        </Badge>
    props:
      - name: badgeContent
        type: expression
        label: Badge content
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: standard, value: "standard" }
          - { label: dot, value: "dot" }
      - name: max
        type: number
        label: Max
      - name: children
        type: expression
        label: Content (JSX)
  - label: Chip
    tagName: Chip
    category: Data Display
    snippet: <Chip label="Chip" />
    props:
      - name: label
        type: string
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: filled, value: "filled" }
          - { label: outlined, value: "outlined" }
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: icon
        type: expression
        label: Icon
      - name: onDelete
        type: expression
        label: On delete
      - name: disabled
        type: boolean
        label: Disabled
  - label: Divider
    tagName: Divider
    category: Data Display
    snippet: <Divider />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: fullWidth, value: "fullWidth" }
          - { label: inset, value: "inset" }
          - { label: middle, value: "middle" }
      - name: textAlign
        type: string
        label: Text align
        options:
          - { label: left, value: "left" }
          - { label: center, value: "center" }
          - { label: right, value: "right" }
      - name: flexItem
        type: boolean
        label: Flex item
      - name: children
        type: expression
        label: Content (JSX)
  - label: List
    tagName: List
    category: Data Display
    snippet: |
        <List>
          <ListItem disablePadding>
            <ListItemButton>
              <ListItemText primary="Item 1" secondary="Description" />
            </ListItemButton>
          </ListItem>
          <ListItem disablePadding>
            <ListItemButton>
              <ListItemText primary="Item 2" secondary="Description" />
            </ListItemButton>
          </ListItem>
        </List>
    props:
      - name: dense
        type: boolean
        label: Dense
      - name: disablePadding
        type: boolean
        label: Disable padding
      - name: children
        type: expression
        label: Content (JSX)
  - label: List Item
    tagName: ListItem
    category: Data Display
    snippet: |
        <ListItem disablePadding>
          <ListItemText primary="Item" />
        </ListItem>
    props:
      - name: disablePadding
        type: boolean
        label: Disable padding
      - name: divider
        type: boolean
        label: Divider
      - name: children
        type: expression
        label: Content (JSX)
  - label: List Item Button
    tagName: ListItemButton
    category: Data Display
    snippet: |
        <ListItemButton selected>
          <ListItemText primary="Item" />
        </ListItemButton>
    props:
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: List Item Text
    tagName: ListItemText
    category: Data Display
    snippet: <ListItemText primary="Primary" secondary="Secondary" />
    props:
      - name: primary
        type: string
        label: Primary
      - name: secondary
        type: string
        label: Secondary
  - label: List Item Icon
    tagName: ListItemIcon
    category: Data Display
    snippet: |
        <ListItemIcon>
          <span>•</span>
        </ListItemIcon>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: List Item Avatar
    tagName: ListItemAvatar
    category: Data Display
    snippet: |
        <ListItemAvatar>
          <Avatar>A</Avatar>
        </ListItemAvatar>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: List Subheader
    tagName: ListSubheader
    category: Data Display
    snippet: <ListSubheader>Section</ListSubheader>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Container
    tagName: TableContainer
    category: Data Display
    snippet: |
        <TableContainer component={Paper}>
          <Table>
            <TableHead>
              <TableRow>
                <TableCell>Name</TableCell>
                <TableCell align="right">Value</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              <TableRow>
                <TableCell>Row 1</TableCell>
                <TableCell align="right">42</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </TableContainer>
    props:
      - name: component
        type: string
        label: Component
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table
    tagName: Table
    category: Data Display
    snippet: |
        <Table size="small">

        </Table>
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
      - name: stickyHeader
        type: boolean
        label: Sticky header
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Head
    tagName: TableHead
    category: Data Display
    snippet: |
        <TableHead>
          <TableRow>
            <TableCell>Header</TableCell>
          </TableRow>
        </TableHead>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Body
    tagName: TableBody
    category: Data Display
    snippet: |
        <TableBody>
          <TableRow>
            <TableCell>Cell</TableCell>
          </TableRow>
        </TableBody>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Footer
    tagName: TableFooter
    category: Data Display
    snippet: |
        <TableFooter>
          <TableRow>
            <TableCell>Footer</TableCell>
          </TableRow>
        </TableFooter>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Row
    tagName: TableRow
    category: Data Display
    snippet: |
        <TableRow>
          <TableCell>Cell</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Cell
    tagName: TableCell
    category: Data Display
    snippet: <TableCell>Cell</TableCell>
    props:
      - name: align
        type: string
        label: Align
        options:
          - { label: left, value: "left" }
          - { label: center, value: "center" }
          - { label: right, value: "right" }
      - name: padding
        type: string
        label: Padding
        options:
          - { label: normal, value: "normal" }
          - { label: checkbox, value: "checkbox" }
          - { label: "none", value: "none" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table Pagination
    tagName: TablePagination
    category: Data Display
    snippet: |
        <Table>
          <TableFooter>
            <TableRow>
              <TablePagination count={100} rowsPerPage={10} page={0} onPageChange={() => {}} />
            </TableRow>
          </TableFooter>
        </Table>
    props:
      - name: count
        type: number
        label: Count
      - name: rowsPerPage
        type: number
        label: Rows per page
      - name: page
        type: number
        label: Page
  - label: Table Sort Label
    tagName: TableSortLabel
    category: Data Display
    snippet: <TableSortLabel active direction="asc">Name</TableSortLabel>
    props:
      - name: active
        type: boolean
        label: Active
      - name: direction
        type: string
        label: Direction
        options:
          - { label: asc, value: "asc" }
          - { label: desc, value: "desc" }
      - name: children
        type: expression
        label: Content (JSX)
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
      - name: arrow
        type: boolean
        label: Arrow
      - name: children
        type: expression
        label: Content (JSX)
  - label: Icon
    tagName: Icon
    category: Data Display
    snippet: <Icon>star</Icon>
    props:
      - name: fontSize
        type: string
        label: Font size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
          - { label: inherit, value: "inherit" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: action, value: "action" }
          - { label: error, value: "error" }
          - { label: disabled, value: "disabled" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Svg Icon
    tagName: SvgIcon
    category: Data Display
    snippet: |
        <SvgIcon>
          <path d="M12 2l3 7h7l-5.5 4 2 7L12 16l-6.5 4 2-7L2 9h7z" />
        </SvgIcon>
    props:
      - name: fontSize
        type: string
        label: Font size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: action, value: "action" }
          - { label: error, value: "error" }
      - name: children
        type: expression
        label: Content (JSX)

  # --- Navigation ---
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
        <Tabs value={0}>
          <Tab label="Tab 1" />
          <Tab label="Tab 2" />
          <Tab label="Tab 3" />
        </Tabs>
    props:
      - name: value
        type: expression
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: standard, value: "standard" }
          - { label: scrollable, value: "scrollable" }
          - { label: fullWidth, value: "fullWidth" }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: centered
        type: boolean
        label: Centered
      - name: textColor
        type: string
        label: Text color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: inherit, value: "inherit" }
      - name: indicatorColor
        type: string
        label: Indicator color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab label="Tab" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: icon
        type: expression
        label: Icon
      - name: iconPosition
        type: string
        label: Icon position
        options:
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
          - { label: start, value: "start" }
          - { label: end, value: "end" }
      - name: disabled
        type: boolean
        label: Disabled
  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
        <Breadcrumbs>
          <Link underline="hover" color="inherit" href="#">Home</Link>
          <Link underline="hover" color="inherit" href="#">Section</Link>
          <Typography color="text.primary">Current</Typography>
        </Breadcrumbs>
    props:
      - name: separator
        type: string
        label: Separator
      - name: maxItems
        type: number
        label: Max items
      - name: children
        type: expression
        label: Content (JSX)
  - label: Bottom Navigation
    tagName: BottomNavigation
    category: Navigation
    snippet: |
        <BottomNavigation showLabels value={0}>
          <BottomNavigationAction label="Home" />
          <BottomNavigationAction label="Search" />
          <BottomNavigationAction label="Profile" />
        </BottomNavigation>
    props:
      - name: value
        type: expression
        label: Value
      - name: showLabels
        type: boolean
        label: Show labels
      - name: children
        type: expression
        label: Content (JSX)
  - label: Bottom Navigation Action
    tagName: BottomNavigationAction
    category: Navigation
    snippet: <BottomNavigationAction label="Home" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: icon
        type: expression
        label: Icon
  - label: Drawer
    tagName: Drawer
    category: Navigation
    snippet: |
        <Drawer variant="permanent">
          <List>
            <ListItem disablePadding>
              <ListItemButton>
                <ListItemText primary="Inbox" />
              </ListItemButton>
            </ListItem>
          </List>
        </Drawer>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: permanent, value: "permanent" }
          - { label: persistent, value: "persistent" }
          - { label: temporary, value: "temporary" }
      - name: anchor
        type: string
        label: Anchor
        options:
          - { label: left, value: "left" }
          - { label: right, value: "right" }
          - { label: top, value: "top" }
          - { label: bottom, value: "bottom" }
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content (JSX)
  - label: App Bar
    tagName: AppBar
    category: Navigation
    snippet: |
        <AppBar position="static">
          <Toolbar>
            <Typography variant="h6">Title</Typography>
          </Toolbar>
        </AppBar>
    props:
      - name: position
        type: string
        label: Position
        options:
          - { label: fixed, value: "fixed" }
          - { label: absolute, value: "absolute" }
          - { label: sticky, value: "sticky" }
          - { label: static, value: "static" }
          - { label: relative, value: "relative" }
      - name: color
        type: string
        label: Color
        options:
          - { label: default, value: "default" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: transparent, value: "transparent" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Toolbar
    tagName: Toolbar
    category: Navigation
    snippet: |
        <Toolbar>
          <Typography variant="h6">Title</Typography>
        </Toolbar>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: regular, value: "regular" }
          - { label: dense, value: "dense" }
      - name: disableGutters
        type: boolean
        label: Disable gutters
      - name: children
        type: expression
        label: Content (JSX)
  - label: Menu
    tagName: Menu
    category: Navigation
    snippet: |
        <Paper>
          <MenuList>
            <MenuItem>Profile</MenuItem>
            <MenuItem>Settings</MenuItem>
            <MenuItem>Logout</MenuItem>
          </MenuList>
        </Paper>
    props:
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content (JSX)
  - label: Menu List
    tagName: MenuList
    category: Navigation
    snippet: |
        <Paper>
          <MenuList>
            <MenuItem>Profile</MenuItem>
            <MenuItem>Settings</MenuItem>
          </MenuList>
        </Paper>
    props:
      - name: dense
        type: boolean
        label: Dense
      - name: children
        type: expression
        label: Content (JSX)
  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: <Pagination count={10} />
    props:
      - name: count
        type: number
        label: Count
      - name: page
        type: number
        label: Page
      - name: variant
        type: string
        label: Variant
        options:
          - { label: text, value: "text" }
          - { label: outlined, value: "outlined" }
      - name: shape
        type: string
        label: Shape
        options:
          - { label: circular, value: "circular" }
          - { label: rounded, value: "rounded" }
      - name: color
        type: string
        label: Color
        options:
          - { label: standard, value: "standard" }
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
      - name: size
        type: string
        label: Size
        options:
          - { label: small, value: "small" }
          - { label: medium, value: "medium" }
          - { label: large, value: "large" }
  - label: Pagination Item
    tagName: PaginationItem
    category: Navigation
    snippet: <PaginationItem page={1} />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: page, value: "page" }
          - { label: first, value: "first" }
          - { label: last, value: "last" }
          - { label: next, value: "next" }
          - { label: previous, value: "previous" }
  - label: Stepper
    tagName: Stepper
    category: Navigation
    snippet: |
        <Stepper activeStep={1}>
          <Step>
            <StepLabel>Select</StepLabel>
          </Step>
          <Step>
            <StepLabel>Configure</StepLabel>
          </Step>
          <Step>
            <StepLabel>Confirm</StepLabel>
          </Step>
        </Stepper>
    props:
      - name: activeStep
        type: number
        label: Active step
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: horizontal, value: "horizontal" }
          - { label: vertical, value: "vertical" }
      - name: alternativeLabel
        type: boolean
        label: Alternative label
      - name: children
        type: expression
        label: Content (JSX)
  - label: Step
    tagName: Step
    category: Navigation
    snippet: |
        <Step completed>
          <StepLabel>Step</StepLabel>
        </Step>
    props:
      - name: completed
        type: boolean
        label: Completed
      - name: active
        type: boolean
        label: Active
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Step Label
    tagName: StepLabel
    category: Navigation
    snippet: <StepLabel>Step label</StepLabel>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Step Content
    tagName: StepContent
    category: Navigation
    snippet: |
        <StepContent>
          <Typography>Step content</Typography>
        </StepContent>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Step Button
    tagName: StepButton
    category: Navigation
    snippet: <StepButton>Step</StepButton>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Mobile Stepper
    tagName: MobileStepper
    category: Navigation
    snippet: <MobileStepper variant="dots" steps={3} activeStep={0} position="static" nextButton={<Button size="small">Next</Button>} backButton={<Button size="small">Back</Button>} />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: text, value: "text" }
          - { label: dots, value: "dots" }
          - { label: progress, value: "progress" }
      - name: steps
        type: number
        label: Steps
      - name: position
        type: string
        label: Position
        options:
          - { label: bottom, value: "bottom" }
          - { label: top, value: "top" }
          - { label: static, value: "static" }
      - name: activeStep
        type: number
        label: Active step

  # --- Feedback & overlays ---
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert severity="info">This is an informational alert.</Alert>
    props:
      - name: severity
        type: string
        label: Severity
        options:
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
          - { label: info, value: "info" }
          - { label: success, value: "success" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: standard, value: "standard" }
          - { label: filled, value: "filled" }
          - { label: outlined, value: "outlined" }
      - name: color
        type: string
        label: Color
        options:
          - { label: error, value: "error" }
          - { label: warning, value: "warning" }
          - { label: info, value: "info" }
          - { label: success, value: "success" }
      - name: icon
        type: expression
        label: Icon
      - name: onClose
        type: expression
        label: On close
      - name: children
        type: expression
        label: Message
  - label: Alert Title
    tagName: AlertTitle
    category: Feedback
    snippet: <AlertTitle>Title</AlertTitle>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Snackbar
    tagName: Snackbar
    category: Feedback
    snippet: <Snackbar open message="Note archived" autoHideDuration={6000} />
    props:
      - name: open
        type: boolean
        label: Open
      - name: message
        type: string
        label: Message
      - name: autoHideDuration
        type: number
        label: Auto-hide (ms)
      - name: anchorOrigin
        type: expression
        label: Anchor origin
  - label: Dialog
    tagName: Dialog
    category: Feedback
    snippet: |
        <Dialog open maxWidth="sm" fullWidth>
          <DialogTitle>Dialog title</DialogTitle>
          <DialogContent>
            <DialogContentText>Dialog description text.</DialogContentText>
          </DialogContent>
          <DialogActions>
            <Button>Cancel</Button>
            <Button variant="contained">Confirm</Button>
          </DialogActions>
        </Dialog>
    props:
      - name: open
        type: boolean
        label: Open
      - name: maxWidth
        type: string
        label: Max width
        options:
          - { label: xs, value: "xs" }
          - { label: sm, value: "sm" }
          - { label: md, value: "md" }
          - { label: lg, value: "lg" }
          - { label: xl, value: "xl" }
      - name: fullWidth
        type: boolean
        label: Full width
      - name: fullScreen
        type: boolean
        label: Full screen
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog Title
    tagName: DialogTitle
    category: Feedback
    snippet: <DialogTitle>Title</DialogTitle>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog Content
    tagName: DialogContent
    category: Feedback
    snippet: |
        <DialogContent>

        </DialogContent>
    props:
      - name: dividers
        type: boolean
        label: Dividers
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog Content Text
    tagName: DialogContentText
    category: Feedback
    snippet: <DialogContentText>Description text.</DialogContentText>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog Actions
    tagName: DialogActions
    category: Feedback
    snippet: |
        <DialogActions>
          <Button>Cancel</Button>
          <Button variant="contained">OK</Button>
        </DialogActions>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popover
    tagName: Popover
    category: Feedback
    snippet: |
        <Popover open anchorReference="none" sx={{ "& .MuiPopover-paper": { position: "relative", p: 2 } }}>
          <Typography>Popover content.</Typography>
        </Popover>
    props:
      - name: open
        type: boolean
        label: Open
      - name: anchorOrigin
        type: expression
        label: Anchor origin
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popper
    tagName: Popper
    category: Feedback
    snippet: |
        <Box sx={{ p: 2, border: "1px solid", borderColor: "divider", borderRadius: 1 }}>
          <Typography>Popper anchors to a target element.</Typography>
        </Box>
    props:
      - name: open
        type: boolean
        label: Open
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
  - label: Linear Progress
    tagName: LinearProgress
    category: Feedback
    snippet: <LinearProgress />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: determinate, value: "determinate" }
          - { label: indeterminate, value: "indeterminate" }
          - { label: buffer, value: "buffer" }
          - { label: query, value: "query" }
      - name: value
        type: number
        label: Value (0-100)
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
  - label: Circular Progress
    tagName: CircularProgress
    category: Feedback
    snippet: <CircularProgress />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: determinate, value: "determinate" }
          - { label: indeterminate, value: "indeterminate" }
      - name: value
        type: number
        label: Value (0-100)
      - name: size
        type: number
        label: Size (px)
      - name: thickness
        type: number
        label: Thickness
      - name: color
        type: string
        label: Color
        options:
          - { label: primary, value: "primary" }
          - { label: secondary, value: "secondary" }
          - { label: success, value: "success" }
          - { label: error, value: "error" }
          - { label: info, value: "info" }
          - { label: warning, value: "warning" }
  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: |
        <Stack spacing={1}>
          <Skeleton variant="text" sx={{ fontSize: "1rem" }} />
          <Skeleton variant="circular" width={40} height={40} />
          <Skeleton variant="rectangular" height={60} />
          <Skeleton variant="rounded" height={60} />
        </Stack>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: text, value: "text" }
          - { label: circular, value: "circular" }
          - { label: rectangular, value: "rectangular" }
          - { label: rounded, value: "rounded" }
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: animation
        type: string
        label: Animation
        options:
          - { label: pulse, value: "pulse" }
          - { label: wave, value: "wave" }
  - label: Collapse
    tagName: Collapse
    category: Feedback
    snippet: |
        <Collapse in>
          <Paper sx={{ p: 2 }}>Collapsible content.</Paper>
        </Collapse>
    props:
      - name: in
        type: boolean
        label: In
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: vertical, value: "vertical" }
          - { label: horizontal, value: "horizontal" }
      - name: timeout
        type: number
        label: Timeout (ms)
      - name: children
        type: expression
        label: Content (JSX)
  - label: Fade
    tagName: Fade
    category: Feedback
    snippet: |
        <Fade in>
          <Paper sx={{ p: 2 }}>Fading content.</Paper>
        </Fade>
    props:
      - name: in
        type: boolean
        label: In
      - name: timeout
        type: number
        label: Timeout (ms)
      - name: children
        type: expression
        label: Content (JSX)
  - label: Grow
    tagName: Grow
    category: Feedback
    snippet: |
        <Grow in>
          <Paper sx={{ p: 2 }}>Growing content.</Paper>
        </Grow>
    props:
      - name: in
        type: boolean
        label: In
      - name: timeout
        type: number
        label: Timeout (ms)
      - name: children
        type: expression
        label: Content (JSX)
  - label: Slide
    tagName: Slide
    category: Feedback
    snippet: |
        <Slide in direction="up">
          <Paper sx={{ p: 2 }}>Sliding content.</Paper>
        </Slide>
    props:
      - name: in
        type: boolean
        label: In
      - name: direction
        type: string
        label: Direction
        options:
          - { label: left, value: "left" }
          - { label: right, value: "right" }
          - { label: up, value: "up" }
          - { label: down, value: "down" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Zoom
    tagName: Zoom
    category: Feedback
    snippet: |
        <Zoom in>
          <Paper sx={{ p: 2 }}>Zooming content.</Paper>
        </Zoom>
    props:
      - name: in
        type: boolean
        label: In
      - name: timeout
        type: number
        label: Timeout (ms)
      - name: children
        type: expression
        label: Content (JSX)
`;
