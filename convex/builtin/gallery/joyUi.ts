export const JOY_UI_YAML = `name: Joy UI
# MUI's Joy UI — same emotion stack as Material UI but with a friendlier
# default look. CssVarsProvider + CssBaseline wrap the preview.
#
# Four universal props recur across almost every component: variant
# (solid/soft/outlined/plain), color (primary/neutral/danger/success/warning)
# and size (sm/md/lg), plus startDecorator/endDecorator slots. Compound parts
# (Card*, List*, Tabs/Tab*, Modal*, Menu*, Accordion*, Stepper/Step*) are
# separate named exports and each appears in \`scope\`. Modal/Drawer/Menu/
# Snackbar are open-state-driven — they ship as static snippet templates.
source:
  npm: "@mui/joy"
  version: "5.0.0-beta.52"

scope:
  - CssVarsProvider
  - CssBaseline
  # Inputs
  - Autocomplete
  - Button
  - ButtonGroup
  - ToggleButtonGroup
  - Checkbox
  - IconButton
  - Input
  - Radio
  - RadioGroup
  - Select
  - Option
  - Slider
  - Switch
  - Textarea
  # Form helpers
  - FormControl
  - FormLabel
  - FormHelperText
  # Data display
  - AspectRatio
  - Avatar
  - AvatarGroup
  - Badge
  - Chip
  - ChipDelete
  - Divider
  - List
  - ListItem
  - ListItemButton
  - ListItemDecorator
  - ListItemContent
  - ListDivider
  - ListSubheader
  - Table
  - Typography
  # Surfaces
  - Card
  - CardActions
  - CardContent
  - CardCover
  - CardOverflow
  - Sheet
  # Feedback
  - Alert
  - CircularProgress
  - LinearProgress
  - Skeleton
  - Snackbar
  # Navigation
  - Breadcrumbs
  - Link
  - Tabs
  - TabList
  - Tab
  - TabPanel
  - Stepper
  - Step
  - StepButton
  - StepIndicator
  # Layout / Utils
  - Box
  - Container
  - Grid
  - Stack
  - Drawer
  - Modal
  - ModalDialog
  - ModalClose
  - ModalOverflow
  - DialogTitle
  - DialogContent
  - DialogActions
  - Menu
  - MenuButton
  - MenuItem
  - MenuList
  - Dropdown
  - Tooltip
  - Accordion
  - AccordionGroup
  - AccordionSummary
  - AccordionDetails

scopeNamespace: Joy

styleCache:
  kind: emotion
  key: joy-ui

themeModes:
  - light
  - dark

providers:
  - import: CssVarsProvider
    props:
      defaultMode:
        $mode:
          light: light
          dark: dark
    siblings:
      - import: CssBaseline

tokens:
  colors:
    primary: "#0b6bcb"
    neutral: "#555e68"
    danger: "#c41c1c"
    success: "#1f7a1f"
    warning: "#9a5b13"

components:
  # ============================ Inputs ============================
  - label: Autocomplete
    tagName: Autocomplete
    category: Forms
    snippet: <Autocomplete placeholder="Choose a country" options={['USA', 'Canada', 'Mexico']} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: options
        type: expression
        label: Options
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: multiple
        type: boolean
        label: Multiple
      - name: disabled
        type: boolean
        label: Disabled

  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button>Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: endDecorator
        type: expression
        label: End decorator
      - name: loading
        type: boolean
        label: Loading
      - name: fullWidth
        type: boolean
        label: Full width
      - name: disabled
        type: boolean
        label: Disabled

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup>
          <Button>One</Button>
          <Button>Two</Button>
          <Button>Three</Button>
        </ButtonGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: ToggleButtonGroup
    tagName: ToggleButtonGroup
    category: Buttons
    description: Mutually-exclusive button selection; children are Button / IconButton.
    snippet: |
      <ToggleButtonGroup value="left">
          <Button value="left">Left</Button>
          <Button value="center">Center</Button>
          <Button value="right">Right</Button>
        </ToggleButtonGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox label="Accept" />
    props:
      - name: label
        type: string
        label: Label
      - name: checked
        type: boolean
        label: Checked
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: indeterminate
        type: boolean
        label: Indeterminate
      - name: disabled
        type: boolean
        label: Disabled

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton variant="outlined">★</IconButton>
    props:
      - name: children
        type: expression
        label: Icon
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: loading
        type: boolean
        label: Loading
      - name: disabled
        type: boolean
        label: Disabled

  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter value" />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: text }
          - { label: Email, value: email }
          - { label: Password, value: password }
          - { label: Number, value: number }
          - { label: Search, value: search }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: error
        type: boolean
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio label="Option" value="opt" />
    props:
      - name: label
        type: string
        label: Label
      - name: value
        type: string
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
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

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup defaultValue="one">
          <Radio value="one" label="One" />
          <Radio value="two" label="Two" />
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select placeholder="Select…">
          <Option value="a">A</Option>
          <Option value="b">B</Option>
        </Select>
    props:
      - name: children
        type: expression
        label: Options
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: disabled
        type: boolean
        label: Disabled

  - label: Option
    tagName: Option
    category: Forms
    snippet: <Option value="a">Option A</Option>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={40} />
    props:
      - name: defaultValue
        type: number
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
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: marks
        type: boolean
        label: Marks
      - name: disabled
        type: boolean
        label: Disabled

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch />
    props:
      - name: checked
        type: boolean
        label: Checked
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: disabled
        type: boolean
        label: Disabled

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Enter text..." minRows={3} />
    props:
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: minRows
        type: number
        label: Min rows
      - name: maxRows
        type: number
        label: Max rows
      - name: error
        type: boolean
        label: Error
      - name: disabled
        type: boolean
        label: Disabled

  # ============================ Form helpers ============================
  - label: FormControl
    tagName: FormControl
    category: Forms
    snippet: |
      <FormControl>
          <FormLabel>Email</FormLabel>
          <Input placeholder="you@example.com" />
          <FormHelperText>We'll never share your email.</FormHelperText>
        </FormControl>
    props:
      - name: children
        type: expression
        label: Content
      - name: error
        type: boolean
        label: Error
      - name: required
        type: boolean
        label: Required
      - name: disabled
        type: boolean
        label: Disabled
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: FormLabel
    tagName: FormLabel
    category: Forms
    snippet: <FormLabel>Label</FormLabel>
    props:
      - name: children
        type: expression
        label: Content

  - label: FormHelperText
    tagName: FormHelperText
    category: Forms
    snippet: <FormHelperText>Helper text</FormHelperText>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Data display ============================
  - label: AspectRatio
    tagName: AspectRatio
    category: Containers
    snippet: |
      <AspectRatio ratio="16/9">
          <div>Content</div>
        </AspectRatio>
    props:
      - name: children
        type: expression
        label: Content
      - name: ratio
        type: number
        label: Ratio
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }

  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar>DW</Avatar>
    props:
      - name: children
        type: expression
        label: Content
      - name: src
        type: string
        label: Image
      - name: alt
        type: string
        label: Alt text
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup>
          <Avatar>A</Avatar>
          <Avatar>B</Avatar>
          <Avatar>+3</Avatar>
        </AvatarGroup>
    props:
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

  - label: Badge
    tagName: Badge
    category: Data
    snippet: |
      <Badge badgeContent={4}>
          <Avatar>DW</Avatar>
        </Badge>
    props:
      - name: children
        type: expression
        label: Content
      - name: badgeContent
        type: string
        label: Content
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: anchorOrigin
        type: expression
        label: Anchor origin
      - name: badgeInset
        type: string
        label: Badge inset

  - label: Chip
    tagName: Chip
    category: Data
    snippet: <Chip color="primary">Chip</Chip>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: disabled
        type: boolean
        label: Disabled

  - label: ChipDelete
    tagName: ChipDelete
    category: Data
    snippet: |
      <Chip endDecorator={<ChipDelete />}>Deletable</Chip>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: inset
        type: string
        label: Inset
        options:
          - { label: None, value: none }
          - { label: Context, value: context }

  - label: List
    tagName: List
    category: Data
    snippet: |
      <List>
          <ListItem>First</ListItem>
          <ListItem>Second</ListItem>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: marker
        type: string
        label: Marker

  - label: ListItem
    tagName: ListItem
    category: Data
    snippet: <ListItem>List item</ListItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: nested
        type: boolean
        label: Nested
      - name: sticky
        type: boolean
        label: Sticky
      - name: endAction
        type: expression
        label: End action

  - label: ListItemButton
    tagName: ListItemButton
    category: Data
    snippet: <ListItemButton>Clickable item</ListItemButton>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled

  - label: ListItemDecorator
    tagName: ListItemDecorator
    category: Data
    snippet: <ListItemDecorator>★</ListItemDecorator>
    props:
      - name: children
        type: expression
        label: Content

  - label: ListItemContent
    tagName: ListItemContent
    category: Data
    snippet: <ListItemContent>Content</ListItemContent>
    props:
      - name: children
        type: expression
        label: Content

  - label: ListDivider
    tagName: ListDivider
    category: Data
    snippet: <ListDivider />
    props:
      - name: inset
        type: string
        label: Inset
        options:
          - { label: Gutter, value: gutter }
          - { label: Start decorator, value: startDecorator }
          - { label: Start content, value: startContent }

  - label: ListSubheader
    tagName: ListSubheader
    category: Data
    snippet: <ListSubheader>Subheader</ListSubheader>
    props:
      - name: children
        type: expression
        label: Content
      - name: sticky
        type: boolean
        label: Sticky

  - label: Table
    tagName: Table
    category: Tables
    snippet: |
      <Table>
          <thead>
            <tr><th>Name</th><th>Email</th></tr>
          </thead>
          <tbody>
            <tr><td>Alice</td><td>alice@example.com</td></tr>
          </tbody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Plain, value: plain }
          - { label: Outlined, value: outlined }
          - { label: Soft, value: soft }
          - { label: Solid, value: solid }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: borderAxis
        type: string
        label: Border axis
        options:
          - { label: None, value: none }
          - { label: X, value: x }
          - { label: Y, value: y }
          - { label: Both, value: both }
          - { label: X between, value: xBetween }
          - { label: Y between, value: yBetween }
          - { label: Both between, value: bothBetween }
      - name: stickyHeader
        type: boolean
        label: Sticky header
      - name: stripe
        type: string
        label: Stripe
        options:
          - { label: Odd, value: odd }
          - { label: Even, value: even }
      - name: hoverRow
        type: boolean
        label: Hover row

  - label: Typography
    tagName: Typography
    category: Text
    snippet: <Typography level="h2">Heading</Typography>
    props:
      - name: children
        type: expression
        label: Text
      - name: level
        type: string
        label: Level
        options:
          - { label: H1, value: h1 }
          - { label: H2, value: h2 }
          - { label: H3, value: h3 }
          - { label: H4, value: h4 }
          - { label: Title lg, value: title-lg }
          - { label: Title md, value: title-md }
          - { label: Title sm, value: title-sm }
          - { label: Body lg, value: body-lg }
          - { label: Body md, value: body-md }
          - { label: Body sm, value: body-sm }
          - { label: Body xs, value: body-xs }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: noWrap
        type: boolean
        label: No wrap
      - name: gutterBottom
        type: boolean
        label: Gutter bottom

  # ============================ Surfaces ============================
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card variant="outlined">
          <Typography level="h4">Card title</Typography>
          <Typography level="body-sm">Card content</Typography>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }
      - name: invertedColors
        type: boolean
        label: Inverted colors

  - label: CardActions
    tagName: CardActions
    category: Containers
    snippet: |
      <CardActions>
          <Button variant="solid" color="primary">Save</Button>
        </CardActions>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical reverse, value: vertical-reverse }
          - { label: Horizontal reverse, value: horizontal-reverse }
      - name: buttonFlex
        type: string
        label: Button flex

  - label: CardContent
    tagName: CardContent
    category: Containers
    snippet: <CardContent>Content</CardContent>
    props:
      - name: children
        type: expression
        label: Content
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Vertical, value: vertical }
          - { label: Horizontal, value: horizontal }

  - label: CardCover
    tagName: CardCover
    category: Containers
    snippet: |
      <CardCover>
          <img src="https://placehold.co/400x200" alt="Cover" />
        </CardCover>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardOverflow
    tagName: CardOverflow
    category: Containers
    snippet: <CardOverflow>Overflow content</CardOverflow>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }

  - label: Sheet
    tagName: Sheet
    category: Containers
    snippet: |
      <Sheet variant="soft" sx={{ p: 2 }}>

        </Sheet>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }

  # ============================ Feedback ============================
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: <Alert color="primary">Heads up.</Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: endDecorator
        type: expression
        label: End decorator

  - label: CircularProgress
    tagName: CircularProgress
    category: Feedback
    snippet: <CircularProgress determinate value={66} />
    props:
      - name: determinate
        type: boolean
        label: Determinate
      - name: value
        type: number
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: thickness
        type: number
        label: Thickness

  - label: LinearProgress
    tagName: LinearProgress
    category: Feedback
    snippet: <LinearProgress determinate value={40} />
    props:
      - name: determinate
        type: boolean
        label: Determinate
      - name: value
        type: number
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: thickness
        type: number
        label: Thickness

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton variant="rectangular" width={200} height={100} />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Text, value: text }
          - { label: Rectangular, value: rectangular }
          - { label: Circular, value: circular }
          - { label: Inline, value: inline }
          - { label: Overlay, value: overlay }
      - name: width
        type: string
        label: Width
      - name: height
        type: string
        label: Height
      - name: loading
        type: boolean
        label: Loading
      - name: animation
        type: string
        label: Animation
        options:
          - { label: Pulse, value: pulse }
          - { label: Wave, value: wave }

  - label: Snackbar
    tagName: Snackbar
    category: Feedback
    snippet: <Snackbar open={true} variant="soft" color="success">Saved successfully.</Snackbar>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: anchorOrigin
        type: expression
        label: Anchor origin
      - name: open
        type: boolean
        label: Open

  # ============================ Navigation ============================
  - label: Breadcrumbs
    tagName: Breadcrumbs
    category: Navigation
    snippet: |
      <Breadcrumbs>
          <Link href="#">Home</Link>
          <Link href="#">Library</Link>
          <Typography>Data</Typography>
        </Breadcrumbs>
    props:
      - name: children
        type: expression
        label: Items
      - name: separator
        type: string
        label: Separator
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: Link
    tagName: Link
    category: Text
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
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: level
        type: string
        label: Level
        options:
          - { label: Body sm, value: body-sm }
          - { label: Body md, value: body-md }
          - { label: Body lg, value: body-lg }
      - name: underline
        type: string
        label: Underline
        options:
          - { label: None, value: none }
          - { label: Hover, value: hover }
          - { label: Always, value: always }
      - name: startDecorator
        type: expression
        label: Start decorator
      - name: disabled
        type: boolean
        label: Disabled

  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs defaultValue={0}>
          <TabList>
            <Tab>A</Tab>
            <Tab>B</Tab>
          </TabList>
          <TabPanel value={0}>A content</TabPanel>
          <TabPanel value={1}>B content</TabPanel>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: defaultValue
        type: number
        label: Default value

  - label: TabList
    tagName: TabList
    category: Navigation
    snippet: |
      <TabList>
          <Tab>One</Tab>
          <Tab>Two</Tab>
        </TabList>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: disableUnderline
        type: boolean
        label: Disable underline
      - name: tabFlex
        type: string
        label: Tab flex

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab>Tab</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: number
        label: Value
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: disabled
        type: boolean
        label: Disabled

  - label: TabPanel
    tagName: TabPanel
    category: Navigation
    snippet: <TabPanel value={0}>Panel content</TabPanel>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: number
        label: Value

  - label: Stepper
    tagName: Stepper
    category: Navigation
    snippet: |
      <Stepper>
          <Step indicator={<StepIndicator>1</StepIndicator>}>First</Step>
          <Step indicator={<StepIndicator>2</StepIndicator>}>Second</Step>
          <Step indicator={<StepIndicator>3</StepIndicator>}>Third</Step>
        </Stepper>
    props:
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
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: Step
    tagName: Step
    category: Navigation
    snippet: <Step indicator={<StepIndicator>1</StepIndicator>}>Step</Step>
    props:
      - name: children
        type: expression
        label: Content
      - name: indicator
        type: expression
        label: Indicator
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }

  - label: StepButton
    tagName: StepButton
    category: Navigation
    snippet: <StepButton>Step label</StepButton>
    props:
      - name: children
        type: expression
        label: Label

  - label: StepIndicator
    tagName: StepIndicator
    category: Navigation
    snippet: <StepIndicator variant="solid" color="primary">1</StepIndicator>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }

  # ============================ Layout / Utils ============================
  - label: Box
    tagName: Box
    category: Containers
    snippet: |
      <Box sx={{ p: 2 }}>

        </Box>
    props:
      - name: children
        type: expression
        label: Content

  - label: Container
    tagName: Container
    category: Containers
    snippet: |
      <Container maxWidth="md">

        </Container>
    props:
      - name: children
        type: expression
        label: Content
      - name: maxWidth
        type: string
        label: Max width
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }

  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
      <Grid container spacing={2}>
          <Grid xs={6}>One</Grid>
          <Grid xs={6}>Two</Grid>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: container
        type: boolean
        label: Container
      - name: xs
        type: number
        label: Columns (xs)
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing

  - label: Stack
    tagName: Stack
    category: Containers
    snippet: |
      <Stack direction="column" spacing={2}>

        </Stack>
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
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: divider
        type: expression
        label: Divider

  - label: Drawer
    tagName: Drawer
    category: Overlay
    snippet: |
      <Drawer open={true} onClose={() => {}}>
          <Box sx={{ p: 2 }}>Drawer content</Box>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: anchor
        type: string
        label: Anchor
        options:
          - { label: Left, value: left }
          - { label: Right, value: right }
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: open
        type: boolean
        label: Open

  - label: Modal
    tagName: Modal
    category: Overlay
    snippet: |
      <Modal open={true} onClose={() => {}}>
          <ModalDialog>
            <DialogTitle>Modal title</DialogTitle>
            <DialogContent>Modal content</DialogContent>
          </ModalDialog>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: open
        type: boolean
        label: Open

  - label: ModalDialog
    tagName: ModalDialog
    category: Overlay
    snippet: |
      <ModalDialog variant="outlined">
          <DialogTitle>Title</DialogTitle>
          <DialogContent>Content</DialogContent>
        </ModalDialog>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: layout
        type: string
        label: Layout
        options:
          - { label: Center, value: center }
          - { label: Fullscreen, value: fullscreen }

  - label: ModalClose
    tagName: ModalClose
    category: Overlay
    snippet: <ModalClose />
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: ModalOverflow
    tagName: ModalOverflow
    category: Overlay
    description: Wrapper that lets a tall ModalDialog scroll within the viewport.
    snippet: |
      <ModalOverflow>
          <ModalDialog>
            <DialogContent>Tall content</DialogContent>
          </ModalDialog>
        </ModalOverflow>
    props:
      - name: children
        type: expression
        label: Content

  - label: DialogTitle
    tagName: DialogTitle
    category: Overlay
    snippet: <DialogTitle>Dialog title</DialogTitle>
    props:
      - name: children
        type: expression
        label: Content
      - name: level
        type: string
        label: Level

  - label: DialogContent
    tagName: DialogContent
    category: Overlay
    snippet: <DialogContent>Dialog content</DialogContent>
    props:
      - name: children
        type: expression
        label: Content

  - label: DialogActions
    tagName: DialogActions
    category: Overlay
    snippet: |
      <DialogActions>
          <Button variant="solid" color="primary">Confirm</Button>
          <Button variant="plain" color="neutral">Cancel</Button>
        </DialogActions>
    props:
      - name: children
        type: expression
        label: Content
      - name: buttonFlex
        type: string
        label: Button flex

  - label: Menu
    tagName: Menu
    category: Overlay
    snippet: |
      <Menu>
          <MenuItem>Profile</MenuItem>
          <MenuItem>My account</MenuItem>
          <MenuItem>Log out</MenuItem>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: MenuButton
    tagName: MenuButton
    category: Overlay
    snippet: <MenuButton>Open menu</MenuButton>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: MenuItem
    tagName: MenuItem
    category: Overlay
    snippet: <MenuItem>Menu item</MenuItem>
    props:
      - name: children
        type: expression
        label: Label
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled

  - label: MenuList
    tagName: MenuList
    category: Overlay
    snippet: |
      <MenuList>
          <MenuItem>One</MenuItem>
          <MenuItem>Two</MenuItem>
        </MenuList>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }

  - label: Dropdown
    tagName: Dropdown
    category: Overlay
    snippet: |
      <Dropdown>
          <MenuButton>Open</MenuButton>
          <Menu>
            <MenuItem>Profile</MenuItem>
            <MenuItem>Log out</MenuItem>
          </Menu>
        </Dropdown>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tooltip
    tagName: Tooltip
    category: Overlay
    snippet: |
      <Tooltip title="Tooltip text">
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Target
      - name: title
        type: string
        label: Title
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: placement
        type: string
        label: Placement
      - name: arrow
        type: boolean
        label: Arrow

  - label: Accordion
    tagName: Accordion
    category: Containers
    snippet: |
      <AccordionGroup>
          <Accordion>
            <AccordionSummary>First section</AccordionSummary>
            <AccordionDetails>First content</AccordionDetails>
          </Accordion>
          <Accordion>
            <AccordionSummary>Second section</AccordionSummary>
            <AccordionDetails>Second content</AccordionDetails>
          </Accordion>
        </AccordionGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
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

  - label: AccordionGroup
    tagName: AccordionGroup
    category: Containers
    snippet: |
      <AccordionGroup>
          <Accordion>
            <AccordionSummary>Section</AccordionSummary>
            <AccordionDetails>Content</AccordionDetails>
          </Accordion>
        </AccordionGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Soft, value: soft }
          - { label: Outlined, value: outlined }
          - { label: Plain, value: plain }
      - name: color
        type: string
        label: Color
        options:
          - { label: Primary, value: primary }
          - { label: Neutral, value: neutral }
          - { label: Danger, value: danger }
          - { label: Success, value: success }
          - { label: Warning, value: warning }
      - name: size
        type: string
        label: Size
        options:
          - { label: Small, value: sm }
          - { label: Medium, value: md }
          - { label: Large, value: lg }
      - name: transition
        type: string
        label: Transition

  - label: AccordionSummary
    tagName: AccordionSummary
    category: Containers
    snippet: <AccordionSummary>Summary</AccordionSummary>
    props:
      - name: children
        type: expression
        label: Content

  - label: AccordionDetails
    tagName: AccordionDetails
    category: Containers
    snippet: <AccordionDetails>Details</AccordionDetails>
    props:
      - name: children
        type: expression
        label: Content
`;
