export const CHAKRA_UI_YAML = `name: Chakra UI
# Chakra UI v2 — modular, accessible React components. Built on emotion, so we
# declare an \`emotion\` styleCache: the resolver loads @emotion/cache and
# wraps the preview iframe in a CacheProvider so Chakra's runtime-injected
# styles land inside the iframe <head> instead of leaking into the host app.
#
# Compound components (Card*, Tabs/Tab*, Table/Thead/…, Accordion*, Modal*,
# Stat*, Stepper/Step*) are separate named exports, so each part appears in
# \`scope\`. Hook-driven APIs (useToast, useDisclosure) can't be set purely
# via props — Modal/Drawer/Popover/Menu ship as static snippet templates,
# and Toast is omitted entirely (it has no placeable JSX form).
source:
  npm: "@chakra-ui/react"
  version: "2.8.2"
  # Chakra pulls in @emotion/is-prop-valid transitively. esm.sh's default pick
  # for the subdep occasionally 404s against Chakra's declared range — pin it
  # so the resolver hits a known-good build. If you see a "failed to load"
  # error here, check the console for the actual 404'd package + version and
  # add it to this deps map.
  deps: {}

scope:
  - ChakraProvider
  # Layout
  - Box
  - Flex
  - Grid
  - GridItem
  - SimpleGrid
  - Stack
  - HStack
  - VStack
  - Wrap
  - WrapItem
  - Container
  - Center
  - Square
  - Circle
  - AspectRatio
  - Spacer
  # Typography
  - Heading
  - Text
  - Link
  - Code
  - Kbd
  - Highlight
  - OrderedList
  - UnorderedList
  - List
  - ListItem
  - ListIcon
  # Forms
  - Button
  - IconButton
  - ButtonGroup
  - Input
  - InputGroup
  - InputLeftElement
  - InputRightElement
  - InputLeftAddon
  - InputRightAddon
  - Textarea
  - Select
  - NumberInput
  - NumberInputField
  - NumberInputStepper
  - NumberIncrementStepper
  - NumberDecrementStepper
  - PinInput
  - PinInputField
  - Checkbox
  - CheckboxGroup
  - Radio
  - RadioGroup
  - Switch
  - Slider
  - SliderTrack
  - SliderFilledTrack
  - SliderThumb
  - RangeSlider
  - RangeSliderTrack
  - RangeSliderFilledTrack
  - RangeSliderThumb
  - Editable
  - EditablePreview
  - EditableInput
  - FormControl
  - FormLabel
  - FormHelperText
  - FormErrorMessage
  # Data display
  - Badge
  - Tag
  - TagLabel
  - TagLeftIcon
  - TagCloseButton
  - Card
  - CardHeader
  - CardBody
  - CardFooter
  - Avatar
  - AvatarGroup
  - AvatarBadge
  - Divider
  - Table
  - TableContainer
  - Thead
  - Tbody
  - Tfoot
  - Tr
  - Th
  - Td
  - TableCaption
  - Stat
  - StatLabel
  - StatNumber
  - StatHelpText
  - StatArrow
  - StatGroup
  - Image
  # Feedback
  - Alert
  - AlertIcon
  - AlertTitle
  - AlertDescription
  - Spinner
  - Progress
  - CircularProgress
  - CircularProgressLabel
  - Skeleton
  - SkeletonText
  - SkeletonCircle
  # Overlay
  - Modal
  - ModalOverlay
  - ModalContent
  - ModalHeader
  - ModalFooter
  - ModalBody
  - ModalCloseButton
  - Drawer
  - DrawerOverlay
  - DrawerContent
  - DrawerHeader
  - DrawerBody
  - DrawerFooter
  - DrawerCloseButton
  - Popover
  - PopoverTrigger
  - PopoverContent
  - PopoverHeader
  - PopoverBody
  - PopoverArrow
  - PopoverCloseButton
  - Tooltip
  - Menu
  - MenuButton
  - MenuList
  - MenuItem
  - MenuDivider
  - CloseButton
  # Navigation
  - Tabs
  - TabList
  - Tab
  - TabPanels
  - TabPanel
  - Breadcrumb
  - BreadcrumbItem
  - BreadcrumbLink
  - Accordion
  - AccordionItem
  - AccordionButton
  - AccordionPanel
  - AccordionIcon
  - Stepper
  - Step
  - StepIndicator
  - StepStatus
  - StepIcon
  - StepNumber
  - StepTitle
  - StepDescription
  - StepSeparator

scopeNamespace: Chakra

styleCache:
  kind: emotion
  key: chakra-ui

themeModes:
  - light
  - dark

providers:
  - import: ChakraProvider
    props:
      # Chakra's \`colorMode\` is controlled via a prop on ChakraProvider's
      # theme. Flip on the host toggle.
      theme:
        $factory: extendTheme
        $args:
          - config:
              initialColorMode:
                $mode:
                  light: light
                  dark: dark
              useSystemColorMode: false

tokens:
  colors:
    gray: "#718096"
    red: "#E53E3E"
    orange: "#DD6B20"
    yellow: "#D69E2E"
    green: "#38A169"
    teal: "#319795"
    blue: "#3182CE"
    cyan: "#00B5D8"
    purple: "#805AD5"
    pink: "#D53F8C"
    whiteAlpha: "rgba(255,255,255,0.72)"
    blackAlpha: "rgba(0,0,0,0.72)"
  spacing:
    "0": "0"
    "1": "0.25rem"
    "2": "0.5rem"
    "3": "0.75rem"
    "4": "1rem"
    "5": "1.25rem"
    "6": "1.5rem"
    "8": "2rem"
    "10": "2.5rem"
    "12": "3rem"
    "16": "4rem"
  radii:
    None: "0"
    Sm: "0.125rem"
    Md: "0.375rem"
    Lg: "0.5rem"
    Xl: "0.75rem"
    Full: "9999px"
  fontSizes:
    Xs: "0.75rem"
    Sm: "0.875rem"
    Md: "1rem"
    Lg: "1.125rem"
    Xl: "1.25rem"
    "2xl": "1.5rem"
    "3xl": "1.875rem"
    "4xl": "2.25rem"
  fontWeights:
    Normal: "400"
    Medium: "500"
    Semibold: "600"
    Bold: "700"
  shadows:
    Sm: "0 1px 2px 0 rgba(0,0,0,0.05)"
    Base: "0 1px 3px rgba(0,0,0,0.1), 0 1px 2px rgba(0,0,0,0.06)"
    Md: "0 4px 6px rgba(0,0,0,0.05), 0 10px 15px rgba(0,0,0,0.1)"
    Lg: "0 10px 15px rgba(0,0,0,0.1), 0 4px 6px rgba(0,0,0,0.05)"

assets:
  - name: avatar
    url: "https://api.dicebear.com/7.x/personas/svg?seed=Chakra"

components:
  # ============================ Layout ============================
  - label: Box
    tagName: Box
    category: Containers
    description: Chakra's most abstract styled primitive — supports the full style-prop API.
    docsUrl: "https://chakra-ui.com/docs/components/box"
    snippet: |
      <Box p={4} bg="white" borderRadius="md">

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
        type: color
        label: Background
      - name: borderRadius
        type: token
        tokenKind: radii
        label: Radius

  - label: Flex
    tagName: Flex
    category: Containers
    snippet: |
      <Flex gap={4} align="center">

        </Flex>
    props:
      - name: children
        type: expression
        label: Content
      - name: direction
        type: string
        label: Direction
        iconOptions:
          - { value: row, iconKey: arrow-right, title: Row }
          - { value: column, iconKey: arrow-down, title: Column }
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap
      - name: align
        type: string
        label: Align
        iconOptions:
          - { value: flex-start, iconKey: align-left, title: Start }
          - { value: center, iconKey: align-center-h, title: Center }
          - { value: flex-end, iconKey: align-right, title: End }
          - { value: stretch, iconKey: stretch-h, title: Stretch }
      - name: justify
        type: string
        label: Justify
        iconOptions:
          - { value: flex-start, iconKey: align-left, title: Start }
          - { value: center, iconKey: align-center-h, title: Center }
          - { value: flex-end, iconKey: align-right, title: End }
          - { value: space-between, iconKey: space-between-h, title: Space Between }

  - label: Grid
    tagName: Grid
    category: Containers
    snippet: |
      <Grid templateColumns="repeat(3, 1fr)" gap={4}>
          <GridItem>One</GridItem>
          <GridItem>Two</GridItem>
          <GridItem>Three</GridItem>
        </Grid>
    props:
      - name: children
        type: expression
        label: Content
      - name: templateColumns
        type: string
        label: Template columns
      - name: templateRows
        type: string
        label: Template rows
      - name: gap
        type: token
        tokenKind: spacing
        label: Gap

  - label: GridItem
    tagName: GridItem
    category: Containers
    snippet: <GridItem colSpan={1}>Item</GridItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: colSpan
        type: number
        label: Column span
      - name: rowSpan
        type: number
        label: Row span
      - name: colStart
        type: number
        label: Column start

  - label: SimpleGrid
    tagName: SimpleGrid
    category: Containers
    snippet: |
      <SimpleGrid columns={3} spacing={4}>

        </SimpleGrid>
    props:
      - name: children
        type: expression
        label: Content
      - name: columns
        type: number
        label: Columns
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: minChildWidth
        type: string
        label: Min child width

  - label: Stack
    tagName: Stack
    category: Containers
    description: Vertical or horizontal stack with consistent spacing.
    snippet: |
      <Stack spacing={3}>

        </Stack>
    props:
      - name: children
        type: expression
        label: Content
      - name: direction
        type: string
        label: Direction
        options:
          - { label: Column, value: column }
          - { label: Row, value: row }
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing

  - label: VStack
    tagName: VStack
    category: Containers
    snippet: |
      <VStack align="stretch" spacing={3}>

        </VStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: align
        type: string
        label: Align

  - label: HStack
    tagName: HStack
    category: Containers
    snippet: |
      <HStack spacing={3}>

        </HStack>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: align
        type: string
        label: Align

  - label: Wrap
    tagName: Wrap
    category: Containers
    description: Flex container whose children wrap with consistent spacing.
    snippet: |
      <Wrap spacing={3}>
          <WrapItem>One</WrapItem>
          <WrapItem>Two</WrapItem>
        </Wrap>
    props:
      - name: children
        type: expression
        label: Content
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: justify
        type: string
        label: Justify

  - label: WrapItem
    tagName: WrapItem
    category: Containers
    snippet: <WrapItem>Item</WrapItem>
    props:
      - name: children
        type: expression
        label: Content

  - label: Center
    tagName: Center
    category: Containers
    snippet: |
      <Center h="100px">

        </Center>
    props:
      - name: children
        type: expression
        label: Content

  - label: Square
    tagName: Square
    category: Containers
    snippet: <Square size="40px" bg="purple.500" color="white">1</Square>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size

  - label: Circle
    tagName: Circle
    category: Containers
    snippet: <Circle size="40px" bg="tomato" color="white">1</Circle>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size

  - label: AspectRatio
    tagName: AspectRatio
    category: Containers
    snippet: |
      <AspectRatio ratio={16 / 9} maxW="400px">
          <Box bg="gray.200" />
        </AspectRatio>
    props:
      - name: children
        type: expression
        label: Content
      - name: ratio
        type: number
        label: Ratio
      - name: maxW
        type: string
        label: Max width

  - label: Spacer
    tagName: Spacer
    category: Containers
    description: Flexible spacer that fills available space inside a Flex.
    snippet: <Spacer />
    props: []

  # ============================ Typography ============================
  - label: Heading
    tagName: Heading
    category: Text
    snippet: <Heading size="lg">Heading</Heading>
    props:
      - name: children
        type: expression
        label: Heading Text
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: 2xl, value: 2xl }
          - { label: 3xl, value: 3xl }
          - { label: 4xl, value: 4xl }
      - name: as
        type: string
        label: Render as
        options:
          - { label: h1, value: h1 }
          - { label: h2, value: h2 }
          - { label: h3, value: h3 }
          - { label: h4, value: h4 }
          - { label: h5, value: h5 }
          - { label: h6, value: h6 }
      - name: color
        type: color
        label: Color
      - name: noOfLines
        type: number
        label: Truncate lines

  - label: Text
    tagName: Text
    category: Text
    snippet: <Text>Body text</Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: fontSize
        type: token
        tokenKind: fontSize
        label: Font Size
      - name: fontWeight
        type: token
        tokenKind: fontWeight
        label: Weight
      - name: color
        type: color
        label: Color
      - name: noOfLines
        type: number
        label: Truncate lines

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
      - name: color
        type: color
        label: Color
      - name: isExternal
        type: boolean
        label: External

  - label: Code
    tagName: Code
    category: Text
    snippet: <Code>code</Code>
    props:
      - name: children
        type: expression
        label: Content
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
          - { label: pink, value: pink }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Subtle, value: subtle }
          - { label: Outline, value: outline }

  - label: Kbd
    tagName: Kbd
    category: Text
    snippet: <Kbd>⌘ + K</Kbd>
    props:
      - name: children
        type: expression
        label: Content

  - label: Highlight
    tagName: Highlight
    category: Text
    description: Highlights one or more query strings within text.
    snippet: |
      <Text>
          <Highlight query="spotlight" styles={{ px: '1', bg: 'orange.100' }}>
            Put the spotlight on it.
          </Highlight>
        </Text>
    props:
      - name: children
        type: expression
        label: Text
      - name: query
        type: string
        label: Query

  - label: OrderedList
    tagName: OrderedList
    category: Text
    snippet: |
      <OrderedList>
          <ListItem>First</ListItem>
          <ListItem>Second</ListItem>
        </OrderedList>
    props:
      - name: children
        type: expression
        label: Items
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing

  - label: UnorderedList
    tagName: UnorderedList
    category: Text
    snippet: |
      <UnorderedList>
          <ListItem>First</ListItem>
          <ListItem>Second</ListItem>
        </UnorderedList>
    props:
      - name: children
        type: expression
        label: Items
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing

  - label: List
    tagName: List
    category: Text
    snippet: |
      <List spacing={3}>
          <ListItem>First item</ListItem>
          <ListItem>Second item</ListItem>
        </List>
    props:
      - name: children
        type: expression
        label: Items
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: styleType
        type: string
        label: Style type

  - label: ListItem
    tagName: ListItem
    category: Text
    snippet: <ListItem>List item</ListItem>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Forms ============================
  - label: Button
    tagName: Button
    category: Buttons
    description: Solid, outline, ghost, or link variants with Chakra's color-scheme system.
    docsUrl: "https://chakra-ui.com/docs/components/button"
    snippet: <Button colorScheme="blue">Button</Button>
    props:
      - name: children
        type: expression
        label: Label
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: orange, value: orange }
          - { label: green, value: green }
          - { label: teal, value: teal }
          - { label: blue, value: blue }
          - { label: cyan, value: cyan }
          - { label: purple, value: purple }
          - { label: pink, value: pink }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Outline, value: outline }
          - { label: Ghost, value: ghost }
          - { label: Link, value: link }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: leftIcon
        type: expression
        label: Left icon
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isLoading
        type: boolean
        label: Loading

  - label: IconButton
    tagName: IconButton
    category: Buttons
    snippet: <IconButton aria-label="Search" icon={<span>🔍</span>} />
    props:
      - name: aria-label
        type: string
        label: Aria label
      - name: icon
        type: expression
        label: Icon
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Outline, value: outline }
          - { label: Ghost, value: ghost }
          - { label: Link, value: link }
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isRound
        type: boolean
        label: Round

  - label: ButtonGroup
    tagName: ButtonGroup
    category: Buttons
    snippet: |
      <ButtonGroup variant="outline" spacing={3}>
          <Button>Save</Button>
          <Button colorScheme="blue">Cancel</Button>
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
          - { label: Outline, value: outline }
          - { label: Ghost, value: ghost }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: isAttached
        type: boolean
        label: Attached

  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Enter value" />
    props:
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Filled, value: filled }
          - { label: Flushed, value: flushed }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isDisabled
        type: boolean
        label: Disabled
      - name: isInvalid
        type: boolean
        label: Invalid

  - label: InputGroup
    tagName: InputGroup
    category: Forms
    snippet: |
      <InputGroup>
          <InputLeftElement pointerEvents="none">$</InputLeftElement>
          <Input placeholder="Enter amount" />
        </InputGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }

  - label: InputLeftElement
    tagName: InputLeftElement
    category: Forms
    snippet: <InputLeftElement pointerEvents="none">$</InputLeftElement>
    props:
      - name: children
        type: expression
        label: Content

  - label: InputRightElement
    tagName: InputRightElement
    category: Forms
    snippet: <InputRightElement>✓</InputRightElement>
    props:
      - name: children
        type: expression
        label: Content

  - label: InputLeftAddon
    tagName: InputLeftAddon
    category: Forms
    snippet: <InputLeftAddon>https://</InputLeftAddon>
    props:
      - name: children
        type: expression
        label: Content

  - label: InputRightAddon
    tagName: InputRightAddon
    category: Forms
    snippet: <InputRightAddon>.com</InputRightAddon>
    props:
      - name: children
        type: expression
        label: Content

  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Enter text..." />
    props:
      - name: value
        type: string
        label: Value
      - name: placeholder
        type: string
        label: Placeholder
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Outline, value: outline }
          - { label: Filled, value: filled }
          - { label: Flushed, value: flushed }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: rows
        type: number
        label: Rows
      - name: isInvalid
        type: boolean
        label: Invalid

  - label: Select
    tagName: Select
    category: Forms
    snippet: |
      <Select placeholder="Select option">
          <option value="a">A</option>
          <option value="b">B</option>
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
          - { label: Outline, value: outline }
          - { label: Filled, value: filled }
          - { label: Flushed, value: flushed }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: NumberInput
    tagName: NumberInput
    category: Forms
    snippet: |
      <NumberInput defaultValue={15} min={0} max={100}>
          <NumberInputField />
          <NumberInputStepper>
            <NumberIncrementStepper />
            <NumberDecrementStepper />
          </NumberInputStepper>
        </NumberInput>
    props:
      - name: children
        type: expression
        label: Content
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
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }

  - label: PinInput
    tagName: PinInput
    category: Forms
    snippet: |
      <PinInput>
          <PinInputField />
          <PinInputField />
          <PinInputField />
          <PinInputField />
        </PinInput>
    props:
      - name: children
        type: expression
        label: Fields
      - name: value
        type: string
        label: Value
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: type
        type: string
        label: Type
        options:
          - { label: Number, value: number }
          - { label: Alphanumeric, value: alphanumeric }

  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: <Checkbox defaultChecked>Label</Checkbox>
    props:
      - name: children
        type: expression
        label: Label
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isChecked
        type: boolean
        label: Checked
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: CheckboxGroup
    tagName: CheckboxGroup
    category: Forms
    snippet: |
      <CheckboxGroup colorScheme="green" defaultValue={['react']}>
          <Stack spacing={2} direction="row">
            <Checkbox value="react">React</Checkbox>
            <Checkbox value="vue">Vue</Checkbox>
          </Stack>
        </CheckboxGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }

  - label: Radio
    tagName: Radio
    category: Forms
    snippet: <Radio value="1">Option</Radio>
    props:
      - name: children
        type: expression
        label: Label
      - name: value
        type: string
        label: Value
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RadioGroup
    tagName: RadioGroup
    category: Forms
    snippet: |
      <RadioGroup defaultValue="1">
          <Stack direction="row">
            <Radio value="1">First</Radio>
            <Radio value="2">Second</Radio>
          </Stack>
        </RadioGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default value
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }

  - label: Switch
    tagName: Switch
    category: Forms
    snippet: <Switch defaultChecked />
    props:
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isChecked
        type: boolean
        label: Checked
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: Slider
    tagName: Slider
    category: Forms
    snippet: |
      <Slider defaultValue={30}>
          <SliderTrack>
            <SliderFilledTrack />
          </SliderTrack>
          <SliderThumb />
        </Slider>
    props:
      - name: children
        type: expression
        label: Content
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
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: RangeSlider
    tagName: RangeSlider
    category: Forms
    snippet: |
      <RangeSlider defaultValue={[20, 80]}>
          <RangeSliderTrack>
            <RangeSliderFilledTrack />
          </RangeSliderTrack>
          <RangeSliderThumb index={0} />
          <RangeSliderThumb index={1} />
        </RangeSlider>
    props:
      - name: children
        type: expression
        label: Content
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
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: blue, value: blue }
          - { label: teal, value: teal }

  - label: Editable
    tagName: Editable
    category: Forms
    description: Inline-editable text that swaps to an input on click.
    snippet: |
      <Editable defaultValue="Click to edit">
          <EditablePreview />
          <EditableInput />
        </Editable>
    props:
      - name: children
        type: expression
        label: Content
      - name: defaultValue
        type: string
        label: Default value
      - name: placeholder
        type: string
        label: Placeholder
      - name: isDisabled
        type: boolean
        label: Disabled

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
      - name: isRequired
        type: boolean
        label: Required
      - name: isInvalid
        type: boolean
        label: Invalid
      - name: isDisabled
        type: boolean
        label: Disabled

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

  - label: FormErrorMessage
    tagName: FormErrorMessage
    category: Forms
    snippet: <FormErrorMessage>This field is required.</FormErrorMessage>
    props:
      - name: children
        type: expression
        label: Content

  # ============================ Data display ============================
  - label: Badge
    tagName: Badge
    category: Feedback
    snippet: <Badge colorScheme="green">New</Badge>
    props:
      - name: children
        type: expression
        label: Label
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
          - { label: pink, value: pink }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Subtle, value: subtle }
          - { label: Solid, value: solid }
          - { label: Outline, value: outline }

  - label: Tag
    tagName: Tag
    category: Feedback
    snippet: <Tag>label</Tag>
    props:
      - name: children
        type: expression
        label: Label
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: red, value: red }
          - { label: green, value: green }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
          - { label: purple, value: purple }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Subtle, value: subtle }
          - { label: Solid, value: solid }
          - { label: Outline, value: outline }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }

  - label: TagLabel
    tagName: TagLabel
    category: Feedback
    snippet: <TagLabel>Label</TagLabel>
    props:
      - name: children
        type: expression
        label: Content

  - label: TagCloseButton
    tagName: TagCloseButton
    category: Feedback
    snippet: <TagCloseButton />
    props: []

  - label: Card
    tagName: Card
    category: Containers
    snippet: |
      <Card>
          <CardHeader>
            <Heading size="md">Card title</Heading>
          </CardHeader>
          <CardBody>Card body content</CardBody>
          <CardFooter>
            <Button colorScheme="blue">Action</Button>
          </CardFooter>
        </Card>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Elevated, value: elevated }
          - { label: Outline, value: outline }
          - { label: Filled, value: filled }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }

  - label: CardHeader
    tagName: CardHeader
    category: Containers
    snippet: <CardHeader>Header</CardHeader>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardBody
    tagName: CardBody
    category: Containers
    snippet: <CardBody>Body</CardBody>
    props:
      - name: children
        type: expression
        label: Content

  - label: CardFooter
    tagName: CardFooter
    category: Containers
    snippet: <CardFooter>Footer</CardFooter>
    props:
      - name: children
        type: expression
        label: Content

  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: <Avatar name="Dan Abramov" src={assets.avatar} />
    props:
      - name: name
        type: string
        label: Name
      - name: src
        type: string
        label: Image URL
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: 2xl, value: 2xl }
      - name: bg
        type: color
        label: Background

  - label: AvatarGroup
    tagName: AvatarGroup
    category: Data
    snippet: |
      <AvatarGroup size="md" max={2}>
          <Avatar name="Ryan" />
          <Avatar name="Segun" />
          <Avatar name="Kola" />
        </AvatarGroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: max
        type: number
        label: Max
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing

  - label: Divider
    tagName: Divider
    category: Containers
    snippet: <Divider />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Solid, value: solid }
          - { label: Dashed, value: dashed }

  - label: Table
    tagName: Table
    category: Tables
    snippet: |
      <Table variant="simple">
          <Thead>
            <Tr>
              <Th>Name</Th>
              <Th>Email</Th>
            </Tr>
          </Thead>
          <Tbody>
            <Tr>
              <Td>Alice</Td>
              <Td>alice@example.com</Td>
            </Tr>
          </Tbody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Simple, value: simple }
          - { label: Striped, value: striped }
          - { label: Unstyled, value: unstyled }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: blue, value: blue }
          - { label: teal, value: teal }

  - label: TableContainer
    tagName: TableContainer
    category: Tables
    snippet: |
      <TableContainer>
          <Table variant="simple">
            <Tbody>
              <Tr><Td>Cell</Td></Tr>
            </Tbody>
          </Table>
        </TableContainer>
    props:
      - name: children
        type: expression
        label: Content

  - label: Thead
    tagName: Thead
    category: Tables
    snippet: |
      <Thead>
          <Tr><Th>Heading</Th></Tr>
        </Thead>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tbody
    tagName: Tbody
    category: Tables
    snippet: |
      <Tbody>
          <Tr><Td>Cell</Td></Tr>
        </Tbody>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tfoot
    tagName: Tfoot
    category: Tables
    snippet: |
      <Tfoot>
          <Tr><Th>Footer</Th></Tr>
        </Tfoot>
    props:
      - name: children
        type: expression
        label: Content

  - label: Tr
    tagName: Tr
    category: Tables
    snippet: <Tr><Td>Cell</Td></Tr>
    props:
      - name: children
        type: expression
        label: Content

  - label: Th
    tagName: Th
    category: Tables
    snippet: <Th>Heading</Th>
    props:
      - name: children
        type: expression
        label: Content
      - name: isNumeric
        type: boolean
        label: Numeric

  - label: Td
    tagName: Td
    category: Tables
    snippet: <Td>Cell</Td>
    props:
      - name: children
        type: expression
        label: Content
      - name: isNumeric
        type: boolean
        label: Numeric

  - label: TableCaption
    tagName: TableCaption
    category: Tables
    snippet: <TableCaption>Table caption</TableCaption>
    props:
      - name: children
        type: expression
        label: Content
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Bottom, value: bottom }

  - label: Stat
    tagName: Stat
    category: Data
    snippet: |
      <Stat>
          <StatLabel>Revenue</StatLabel>
          <StatNumber>$45,000</StatNumber>
          <StatHelpText>
            <StatArrow type="increase" />
            23%
          </StatHelpText>
        </Stat>
    props:
      - name: children
        type: expression
        label: Content

  - label: StatLabel
    tagName: StatLabel
    category: Data
    snippet: <StatLabel>Label</StatLabel>
    props:
      - name: children
        type: expression
        label: Content

  - label: StatNumber
    tagName: StatNumber
    category: Data
    snippet: <StatNumber>$45,000</StatNumber>
    props:
      - name: children
        type: expression
        label: Content

  - label: StatHelpText
    tagName: StatHelpText
    category: Data
    snippet: <StatHelpText>Since last month</StatHelpText>
    props:
      - name: children
        type: expression
        label: Content

  - label: StatArrow
    tagName: StatArrow
    category: Data
    snippet: <StatArrow type="increase" />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Increase, value: increase }
          - { label: Decrease, value: decrease }

  - label: StatGroup
    tagName: StatGroup
    category: Data
    snippet: |
      <StatGroup>
          <Stat>
            <StatLabel>Sent</StatLabel>
            <StatNumber>345,670</StatNumber>
          </Stat>
          <Stat>
            <StatLabel>Clicked</StatLabel>
            <StatNumber>45</StatNumber>
          </Stat>
        </StatGroup>
    props:
      - name: children
        type: expression
        label: Content

  - label: Image
    tagName: Image
    category: Data
    snippet: <Image src="https://placehold.co/300x200" alt="Placeholder" borderRadius="md" />
    props:
      - name: src
        type: string
        label: Image URL
      - name: alt
        type: string
        label: Alt text
      - name: boxSize
        type: string
        label: Box size
      - name: borderRadius
        type: token
        tokenKind: radii
        label: Radius
      - name: objectFit
        type: string
        label: Object fit
        options:
          - { label: Cover, value: cover }
          - { label: Contain, value: contain }
          - { label: Fill, value: fill }

  # ============================ Feedback ============================
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: |
      <Alert status="info">
          <AlertIcon />
          <AlertTitle>Heads up!</AlertTitle>
          <AlertDescription>Something happened.</AlertDescription>
        </Alert>
    props:
      - name: children
        type: expression
        label: Content
      - name: status
        type: string
        label: Status
        options:
          - { label: Info, value: info }
          - { label: Warning, value: warning }
          - { label: Success, value: success }
          - { label: Error, value: error }
          - { label: Loading, value: loading }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Subtle, value: subtle }
          - { label: Solid, value: solid }
          - { label: Left Accent, value: left-accent }
          - { label: Top Accent, value: top-accent }

  - label: AlertIcon
    tagName: AlertIcon
    category: Feedback
    snippet: <AlertIcon />
    props: []

  - label: AlertTitle
    tagName: AlertTitle
    category: Feedback
    snippet: <AlertTitle>Title</AlertTitle>
    props:
      - name: children
        type: expression
        label: Content

  - label: AlertDescription
    tagName: AlertDescription
    category: Feedback
    snippet: <AlertDescription>Description</AlertDescription>
    props:
      - name: children
        type: expression
        label: Content

  - label: Spinner
    tagName: Spinner
    category: Feedback
    snippet: <Spinner />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
      - name: color
        type: color
        label: Color
      - name: thickness
        type: string
        label: Thickness
      - name: speed
        type: string
        label: Speed

  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress value={60} />
    props:
      - name: value
        type: number
        label: Value
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: blue, value: blue }
          - { label: green, value: green }
          - { label: teal, value: teal }
          - { label: red, value: red }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: hasStripe
        type: boolean
        label: Striped
      - name: isIndeterminate
        type: boolean
        label: Indeterminate

  - label: CircularProgress
    tagName: CircularProgress
    category: Feedback
    snippet: |
      <CircularProgress value={60} color="green.400">
          <CircularProgressLabel>60%</CircularProgressLabel>
        </CircularProgress>
    props:
      - name: children
        type: expression
        label: Content
      - name: value
        type: number
        label: Value
      - name: size
        type: string
        label: Size
      - name: color
        type: color
        label: Color
      - name: thickness
        type: string
        label: Thickness
      - name: isIndeterminate
        type: boolean
        label: Indeterminate

  - label: Skeleton
    tagName: Skeleton
    category: Feedback
    snippet: <Skeleton height="20px" />
    props:
      - name: children
        type: expression
        label: Content
      - name: isLoaded
        type: boolean
        label: Loaded
      - name: height
        type: string
        label: Height
      - name: width
        type: string
        label: Width

  - label: SkeletonText
    tagName: SkeletonText
    category: Feedback
    snippet: <SkeletonText noOfLines={4} spacing={4} skeletonHeight={2} />
    props:
      - name: noOfLines
        type: number
        label: Lines
      - name: spacing
        type: token
        tokenKind: spacing
        label: Spacing
      - name: skeletonHeight
        type: string
        label: Line height

  - label: SkeletonCircle
    tagName: SkeletonCircle
    category: Feedback
    snippet: <SkeletonCircle size="10" />
    props:
      - name: size
        type: string
        label: Size

  # ============================ Overlay ============================
  - label: Modal
    tagName: Modal
    category: Overlay
    description: Dialog overlay. Uses useDisclosure in practice — shown open here as a static template.
    snippet: |
      <Modal isOpen={true} onClose={() => {}}>
          <ModalOverlay />
          <ModalContent>
            <ModalHeader>Modal title</ModalHeader>
            <ModalCloseButton />
            <ModalBody>Modal body content</ModalBody>
            <ModalFooter>
              <Button colorScheme="blue">Close</Button>
            </ModalFooter>
          </ModalContent>
        </Modal>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Open
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: full, value: full }
      - name: isCentered
        type: boolean
        label: Centered

  - label: Drawer
    tagName: Drawer
    category: Overlay
    snippet: |
      <Drawer isOpen={true} placement="right" onClose={() => {}}>
          <DrawerOverlay />
          <DrawerContent>
            <DrawerCloseButton />
            <DrawerHeader>Drawer title</DrawerHeader>
            <DrawerBody>Drawer body content</DrawerBody>
          </DrawerContent>
        </Drawer>
    props:
      - name: children
        type: expression
        label: Content
      - name: isOpen
        type: boolean
        label: Open
      - name: placement
        type: string
        label: Placement
        options:
          - { label: Top, value: top }
          - { label: Right, value: right }
          - { label: Bottom, value: bottom }
          - { label: Left, value: left }
      - name: size
        type: string
        label: Size
        options:
          - { label: xs, value: xs }
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
          - { label: xl, value: xl }
          - { label: full, value: full }

  - label: Popover
    tagName: Popover
    category: Overlay
    snippet: |
      <Popover>
          <PopoverTrigger>
            <Button>Trigger</Button>
          </PopoverTrigger>
          <PopoverContent>
            <PopoverArrow />
            <PopoverCloseButton />
            <PopoverHeader>Confirmation!</PopoverHeader>
            <PopoverBody>Are you sure?</PopoverBody>
          </PopoverContent>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content
      - name: placement
        type: string
        label: Placement
      - name: trigger
        type: string
        label: Trigger
        options:
          - { label: Click, value: click }
          - { label: Hover, value: hover }

  - label: Tooltip
    tagName: Tooltip
    category: Overlay
    snippet: |
      <Tooltip label="Tooltip text" hasArrow>
          <Button>Hover me</Button>
        </Tooltip>
    props:
      - name: children
        type: expression
        label: Target
      - name: label
        type: string
        label: Label
      - name: placement
        type: string
        label: Placement
      - name: hasArrow
        type: boolean
        label: Arrow

  - label: Menu
    tagName: Menu
    category: Overlay
    snippet: |
      <Menu>
          <MenuButton as={Button}>Actions</MenuButton>
          <MenuList>
            <MenuItem>Download</MenuItem>
            <MenuItem>Create a Copy</MenuItem>
            <MenuDivider />
            <MenuItem>Delete</MenuItem>
          </MenuList>
        </Menu>
    props:
      - name: children
        type: expression
        label: Content

  - label: CloseButton
    tagName: CloseButton
    category: Overlay
    snippet: <CloseButton />
    props:
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isDisabled
        type: boolean
        label: Disabled

  # ============================ Navigation ============================
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
      <Tabs>
          <TabList>
            <Tab>One</Tab>
            <Tab>Two</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>one!</TabPanel>
            <TabPanel>two!</TabPanel>
          </TabPanels>
        </Tabs>
    props:
      - name: children
        type: expression
        label: Content
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Line, value: line }
          - { label: Enclosed, value: enclosed }
          - { label: Enclosed Colored, value: enclosed-colored }
          - { label: Soft Rounded, value: soft-rounded }
          - { label: Solid Rounded, value: solid-rounded }
          - { label: Unstyled, value: unstyled }
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: gray, value: gray }
          - { label: blue, value: blue }
          - { label: teal, value: teal }
      - name: size
        type: string
        label: Size
        options:
          - { label: sm, value: sm }
          - { label: md, value: md }
          - { label: lg, value: lg }
      - name: isFitted
        type: boolean
        label: Fitted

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

  - label: Tab
    tagName: Tab
    category: Navigation
    snippet: <Tab>Tab</Tab>
    props:
      - name: children
        type: expression
        label: Label
      - name: isDisabled
        type: boolean
        label: Disabled

  - label: TabPanels
    tagName: TabPanels
    category: Navigation
    snippet: |
      <TabPanels>
          <TabPanel>Panel one</TabPanel>
          <TabPanel>Panel two</TabPanel>
        </TabPanels>
    props:
      - name: children
        type: expression
        label: Content

  - label: TabPanel
    tagName: TabPanel
    category: Navigation
    snippet: <TabPanel>Panel content</TabPanel>
    props:
      - name: children
        type: expression
        label: Content

  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
      <Breadcrumb separator="/">
          <BreadcrumbItem>
            <BreadcrumbLink href="#">Home</BreadcrumbLink>
          </BreadcrumbItem>
          <BreadcrumbItem isCurrentPage>
            <BreadcrumbLink href="#">Docs</BreadcrumbLink>
          </BreadcrumbItem>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Content
      - name: separator
        type: string
        label: Separator

  - label: BreadcrumbItem
    tagName: BreadcrumbItem
    category: Navigation
    snippet: |
      <BreadcrumbItem>
          <BreadcrumbLink href="#">Link</BreadcrumbLink>
        </BreadcrumbItem>
    props:
      - name: children
        type: expression
        label: Content
      - name: isCurrentPage
        type: boolean
        label: Current page

  - label: BreadcrumbLink
    tagName: BreadcrumbLink
    category: Navigation
    snippet: <BreadcrumbLink href="#">Link</BreadcrumbLink>
    props:
      - name: children
        type: expression
        label: Label
      - name: href
        type: string
        label: URL

  - label: Accordion
    tagName: Accordion
    category: Navigation
    snippet: |
      <Accordion allowToggle>
          <AccordionItem>
            <AccordionButton>
              <Box flex="1" textAlign="left">Section 1</Box>
              <AccordionIcon />
            </AccordionButton>
            <AccordionPanel pb={4}>Panel one content</AccordionPanel>
          </AccordionItem>
        </Accordion>
    props:
      - name: children
        type: expression
        label: Content
      - name: allowMultiple
        type: boolean
        label: Allow multiple
      - name: allowToggle
        type: boolean
        label: Allow toggle

  - label: AccordionItem
    tagName: AccordionItem
    category: Navigation
    snippet: |
      <AccordionItem>
          <AccordionButton>
            <Box flex="1" textAlign="left">Section</Box>
            <AccordionIcon />
          </AccordionButton>
          <AccordionPanel pb={4}>Panel content</AccordionPanel>
        </AccordionItem>
    props:
      - name: children
        type: expression
        label: Content

  - label: AccordionButton
    tagName: AccordionButton
    category: Navigation
    snippet: |
      <AccordionButton>
          <Box flex="1" textAlign="left">Section</Box>
          <AccordionIcon />
        </AccordionButton>
    props:
      - name: children
        type: expression
        label: Content

  - label: AccordionPanel
    tagName: AccordionPanel
    category: Navigation
    snippet: <AccordionPanel pb={4}>Panel content</AccordionPanel>
    props:
      - name: children
        type: expression
        label: Content

  - label: Stepper
    tagName: Stepper
    category: Navigation
    snippet: |
      <Stepper index={1}>
          <Step>
            <StepIndicator>
              <StepStatus complete={<StepIcon />} incomplete={<StepNumber />} active={<StepNumber />} />
            </StepIndicator>
            <Box flexShrink="0">
              <StepTitle>First</StepTitle>
              <StepDescription>Contact info</StepDescription>
            </Box>
            <StepSeparator />
          </Step>
          <Step>
            <StepIndicator>
              <StepStatus complete={<StepIcon />} incomplete={<StepNumber />} active={<StepNumber />} />
            </StepIndicator>
            <Box flexShrink="0">
              <StepTitle>Second</StepTitle>
              <StepDescription>Date & time</StepDescription>
            </Box>
            <StepSeparator />
          </Step>
        </Stepper>
    props:
      - name: children
        type: expression
        label: Content
      - name: index
        type: number
        label: Active index
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: horizontal }
          - { label: Vertical, value: vertical }
      - name: colorScheme
        type: string
        label: Color Scheme
        options:
          - { label: blue, value: blue }
          - { label: teal, value: teal }
`;
