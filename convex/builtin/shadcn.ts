export const SHADCN_YAML = `name: shadcn/ui
# Loaded as a precompiled ESM bundle from the app's public/ folder (built by
# \`npm run build:shadcn-bundle\` from \`src/components/shadcn-ui/*\`). The
# bundle externalises React + the four shared runtime helpers (CVA, Slot,
# clsx, tailwind-merge) so the iframe importmap resolves them to singletons.
# Radix primitives + lucide-react are bundled inline.
#
# The bundle JS + CSS URLs are registered against the \`shadcn\` host slug in
# \`src/adapters/hostModules.tsx\` (\`bundleUrl\` + \`bundleCssUrl\`). The
# resolver dynamic-imports the JS and auto-injects the CSS into the frame's
# stylesheets list. \`source.host\` is the load mechanism for bundles
# shipped by the Statecraft app itself; bring-your-own design systems use
# \`statecraft live register\` (\`kind: live\`) to publish a daemon-built bundle.
source:
  host: "shadcn"

# Named exports from the bundle. The bundle re-exports every Lucide icon as
# a top-level binding (preserving the previous spread behaviour) plus the
# \`Lucide\` namespace for \`<Lucide.Heart />\` style usage. List icons
# explicitly here to make them visible to the components panel; bare
# references in snippets work either way.
scope:
  - Button
  - Input
  - Label
  - Textarea
  - Card
  - CardHeader
  - CardFooter
  - CardTitle
  - CardAction
  - CardDescription
  - CardContent
  - Badge
  - Separator
  - Skeleton
  - AspectRatio
  - ScrollArea
  - ScrollBar
  - RadioGroup
  - RadioGroupItem
  - Checkbox
  - Switch
  - Slider
  - Toggle
  - ToggleGroup
  - ToggleGroupItem
  - Avatar
  - AvatarImage
  - AvatarFallback
  - Table
  - TableHeader
  - TableBody
  - TableFooter
  - TableHead
  - TableRow
  - TableCell
  - TableCaption
  - Breadcrumb
  - BreadcrumbList
  - BreadcrumbItem
  - BreadcrumbLink
  - BreadcrumbPage
  - BreadcrumbSeparator
  - BreadcrumbEllipsis
  - Pagination
  - PaginationContent
  - PaginationItem
  - PaginationLink
  - PaginationPrevious
  - PaginationNext
  - PaginationEllipsis
  - Tabs
  - TabsList
  - TabsTrigger
  - TabsContent
  - Accordion
  - AccordionItem
  - AccordionTrigger
  - AccordionContent
  - Collapsible
  - CollapsibleTrigger
  - CollapsibleContent
  - Alert
  - AlertTitle
  - AlertDescription
  - Progress
  - Dialog
  - DialogTrigger
  - DialogContent
  - DialogHeader
  - DialogFooter
  - DialogTitle
  - DialogDescription
  - DialogClose
  - Sheet
  - SheetTrigger
  - SheetContent
  - SheetHeader
  - SheetFooter
  - SheetTitle
  - SheetDescription
  - SheetClose
  - AlertDialog
  - AlertDialogTrigger
  - AlertDialogContent
  - AlertDialogHeader
  - AlertDialogFooter
  - AlertDialogTitle
  - AlertDialogDescription
  - AlertDialogAction
  - AlertDialogCancel
  - Popover
  - PopoverTrigger
  - PopoverContent
  - PopoverAnchor
  - HoverCard
  - HoverCardTrigger
  - HoverCardContent
  - Tooltip
  - TooltipTrigger
  - TooltipContent
  - TooltipProvider
  - Select
  - SelectGroup
  - SelectValue
  - SelectTrigger
  - SelectContent
  - SelectLabel
  - SelectItem
  - SelectSeparator
  - DropdownMenu
  - DropdownMenuTrigger
  - DropdownMenuContent
  - DropdownMenuItem
  - DropdownMenuCheckboxItem
  - DropdownMenuRadioItem
  - DropdownMenuLabel
  - DropdownMenuSeparator
  - DropdownMenuShortcut
  - DropdownMenuGroup
  - DropdownMenuSub
  - DropdownMenuSubContent
  - DropdownMenuSubTrigger
  - DropdownMenuRadioGroup
  - ContextMenu
  - ContextMenuTrigger
  - ContextMenuContent
  - ContextMenuItem
  - ContextMenuCheckboxItem
  - ContextMenuRadioItem
  - ContextMenuLabel
  - ContextMenuSeparator
  - ContextMenuShortcut
  - ContextMenuGroup
  - ContextMenuSub
  - ContextMenuSubContent
  - ContextMenuSubTrigger
  - ContextMenuRadioGroup
  - Lucide
  - ThemeRoot

providers:
  - import: ThemeRoot

# Companion stylesheet is auto-injected by the resolver from the
# \`shadcn\` host module's \`bundleCssUrl\` — no need to list it here.
# Contains the precompiled Tailwind utilities every component references
# plus the brand polish layer.

fallbackProps:
  - name: children
    type: expression
    label: Content
  - name: className
    type: string
    label: Class name
  - name: style
    type: expression
    label: Style object

tokens:
  colors:
    Slate: "#64748b"
    Gray: "#6b7280"
    Red: "#ef4444"
    Orange: "#f97316"
    Amber: "#f59e0b"
    Yellow: "#eab308"
    Green: "#22c55e"
    Emerald: "#10b981"
    Cyan: "#06b6d4"
    Blue: "#3b82f6"
    Indigo: "#6366f1"
    Violet: "#8b5cf6"
    Pink: "#ec4899"
  spacing:
    "0.5": "2px"
    "1": "4px"
    "2": "8px"
    "3": "12px"
    "4": "16px"
    "6": "24px"
    "8": "32px"
    "12": "48px"
    "16": "64px"
  radii:
    None: "0"
    sm: "2px"
    DEFAULT: "4px"
    md: "6px"
    lg: "8px"
    xl: "12px"
    "2xl": "16px"
    Full: "9999px"

components:
  # --- Layout & Containers ---
  - label: Div
    tagName: div
    category: Containers
    snippet: |
        <div className="flex flex-col gap-4">

        </div>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Section
    tagName: section
    category: Containers
    snippet: |
        <section className="space-y-4">

        </section>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card
    tagName: Card
    category: Containers
    snippet: |
        <Card>
          <CardHeader>
            <CardTitle>Card title</CardTitle>
            <CardDescription>Card description</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm">Card body content.</p>
          </CardContent>
          <CardFooter>
            <Button>Action</Button>
          </CardFooter>
        </Card>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Header
    tagName: CardHeader
    category: Containers
    snippet: |
        <CardHeader>
          <CardTitle>Title</CardTitle>
          <CardDescription>Description</CardDescription>
        </CardHeader>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Title
    tagName: CardTitle
    category: Containers
    snippet: <CardTitle>Card title</CardTitle>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Description
    tagName: CardDescription
    category: Containers
    snippet: <CardDescription>Card description</CardDescription>
    props:
      - name: children
        type: expression
        label: Content (JSX)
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
  - label: Card Footer
    tagName: CardFooter
    category: Containers
    snippet: |
        <CardFooter className="justify-between">

        </CardFooter>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Card Action
    tagName: CardAction
    category: Containers
    snippet: |
        <CardAction>
          <Button variant="ghost" size="icon">x</Button>
        </CardAction>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Separator
    tagName: Separator
    category: Containers
    snippet: <Separator />
    props:
      - name: orientation
        type: string
        label: Orientation
        options:
          - { label: Horizontal, value: "horizontal" }
          - { label: Vertical, value: "vertical" }
      - name: decorative
        type: boolean
        label: Decorative
  - label: Aspect Ratio
    tagName: AspectRatio
    category: Containers
    snippet: |
        <AspectRatio ratio={16 / 9} className="bg-muted rounded-md">
          <img src="https://placehold.co/600x400" alt="" className="h-full w-full rounded-md object-cover" />
        </AspectRatio>
    props:
      - name: ratio
        type: number
        label: Ratio
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Scroll Area
    tagName: ScrollArea
    category: Containers
    snippet: |
        <ScrollArea className="h-48 w-full rounded-md border p-4">
          <p className="text-sm">Scrollable content goes here. Add enough content to overflow the container and a scrollbar appears.</p>
        </ScrollArea>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)

  # --- Typography ---
  - label: Heading 1
    tagName: h1
    category: Typography
    snippet: <h1 className="scroll-m-20 text-4xl font-extrabold tracking-tight">Heading</h1>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Heading 2
    tagName: h2
    category: Typography
    snippet: <h2 className="scroll-m-20 text-3xl font-semibold tracking-tight">Heading</h2>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Heading 3
    tagName: h3
    category: Typography
    snippet: <h3 className="scroll-m-20 text-2xl font-semibold tracking-tight">Heading</h3>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Heading 4
    tagName: h4
    category: Typography
    snippet: <h4 className="scroll-m-20 text-xl font-semibold tracking-tight">Heading</h4>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Paragraph
    tagName: p
    category: Typography
    snippet: <p className="leading-7">Body paragraph text.</p>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Blockquote
    tagName: blockquote
    category: Typography
    snippet: <blockquote className="mt-6 border-l-2 pl-6 italic">Quoted text.</blockquote>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Inline Code
    tagName: code
    category: Typography
    snippet: <code className="relative rounded bg-muted px-[0.3rem] py-[0.2rem] font-mono text-sm font-semibold">npm install</code>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Lead
    tagName: p
    category: Typography
    snippet: <p className="text-xl text-muted-foreground">Lead paragraph for intros.</p>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Muted
    tagName: p
    category: Typography
    snippet: <p className="text-sm text-muted-foreground">Muted helper text.</p>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Kbd
    tagName: kbd
    category: Typography
    snippet: <kbd className="pointer-events-none inline-flex h-5 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium">Ctrl + K</kbd>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Badge
    tagName: Badge
    category: Typography
    snippet: <Badge>Badge</Badge>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: "default" }
          - { label: Secondary, value: "secondary" }
          - { label: Destructive, value: "destructive" }
          - { label: Outline, value: "outline" }
      - name: children
        type: expression
        label: Label

  # --- Buttons & Actions ---
  - label: Button
    tagName: Button
    category: Buttons
    snippet: <Button>Click me</Button>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: "default" }
          - { label: Secondary, value: "secondary" }
          - { label: Destructive, value: "destructive" }
          - { label: Outline, value: "outline" }
          - { label: Ghost, value: "ghost" }
          - { label: Link, value: "link" }
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: "default" }
          - { label: Sm, value: "sm" }
          - { label: Lg, value: "lg" }
          - { label: Icon, value: "icon" }
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Button text
  - label: Toggle
    tagName: Toggle
    category: Buttons
    snippet: <Toggle aria-label="Toggle bold">B</Toggle>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: "default" }
          - { label: Outline, value: "outline" }
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: "default" }
          - { label: Sm, value: "sm" }
          - { label: Lg, value: "lg" }
      - name: pressed
        type: boolean
        label: Pressed
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: Toggle Group
    tagName: ToggleGroup
    category: Buttons
    snippet: |
        <ToggleGroup type="single" defaultValue="center">
          <ToggleGroupItem value="left">Left</ToggleGroupItem>
          <ToggleGroupItem value="center">Center</ToggleGroupItem>
          <ToggleGroupItem value="right">Right</ToggleGroupItem>
        </ToggleGroup>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Single, value: "single" }
          - { label: Multiple, value: "multiple" }
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: "default" }
          - { label: Outline, value: "outline" }
      - name: size
        type: string
        label: Size
        options:
          - { label: Default, value: "default" }
          - { label: Sm, value: "sm" }
          - { label: Lg, value: "lg" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: ToggleGroupItem
    tagName: ToggleGroupItem
    category: Buttons
    snippet: <ToggleGroupItem value="a">Option</ToggleGroupItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)

  # --- Inputs & Forms ---
  - label: Input
    tagName: Input
    category: Forms
    snippet: <Input placeholder="Type here..." />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: "text" }
          - { label: Email, value: "email" }
          - { label: Password, value: "password" }
          - { label: Number, value: "number" }
          - { label: Search, value: "search" }
          - { label: Tel, value: "tel" }
          - { label: Url, value: "url" }
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
  - label: Textarea
    tagName: Textarea
    category: Forms
    snippet: <Textarea placeholder="Type your message..." />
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
  - label: Label
    tagName: Label
    category: Forms
    snippet: <Label htmlFor="field">Label</Label>
    props:
      - name: htmlFor
        type: string
        label: For (input id)
      - name: children
        type: expression
        label: Content (JSX)
  - label: Field (label + input)
    tagName: div
    category: Forms
    snippet: |
        <div className="grid gap-2">
          <Label htmlFor="field">Label</Label>
          <Input id="field" placeholder="..." />
        </div>
    props: []
  - label: Checkbox
    tagName: Checkbox
    category: Forms
    snippet: |
        <div className="flex items-center gap-2">
          <Checkbox id="cb" defaultChecked />
          <Label htmlFor="cb">Accept terms</Label>
        </div>
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: disabled
        type: boolean
        label: Disabled
  - label: Radio Group
    tagName: RadioGroup
    category: Forms
    snippet: |
        <RadioGroup defaultValue="a">
          <div className="flex items-center gap-2">
            <RadioGroupItem value="a" id="a" />
            <Label htmlFor="a">Option A</Label>
          </div>
          <div className="flex items-center gap-2">
            <RadioGroupItem value="b" id="b" />
            <Label htmlFor="b">Option B</Label>
          </div>
        </RadioGroup>
    props:
      - name: defaultValue
        type: string
        label: Default value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: RadioGroupItem
    tagName: RadioGroupItem
    category: Forms
    snippet: <RadioGroupItem value="a" id="a" />
    props:
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
  - label: Switch
    tagName: Switch
    category: Forms
    snippet: |
        <div className="flex items-center gap-2">
          <Switch id="sw" defaultChecked />
          <Label htmlFor="sw">Airplane mode</Label>
        </div>
    props:
      - name: defaultChecked
        type: boolean
        label: Default checked
      - name: disabled
        type: boolean
        label: Disabled
  - label: Slider
    tagName: Slider
    category: Forms
    snippet: <Slider defaultValue={[50]} max={100} step={1} />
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
      - name: disabled
        type: boolean
        label: Disabled
  - label: Select
    tagName: Select
    category: Forms
    snippet: |
        <Select defaultValue="apple">
          <SelectTrigger className="w-[200px]">
            <SelectValue placeholder="Select a fruit" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="apple">Apple</SelectItem>
            <SelectItem value="banana">Banana</SelectItem>
            <SelectItem value="orange">Orange</SelectItem>
          </SelectContent>
        </Select>
    props:
      - name: defaultValue
        type: string
        label: Default value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content (JSX)
  - label: SelectTrigger
    tagName: SelectTrigger
    category: Forms
    snippet: |
        <SelectTrigger className="w-[200px]">
          <SelectValue placeholder="Select..." />
        </SelectTrigger>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: SelectContent
    tagName: SelectContent
    category: Forms
    snippet: |
        <SelectContent>
          <SelectItem value="a">Item A</SelectItem>
        </SelectContent>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: SelectItem
    tagName: SelectItem
    category: Forms
    snippet: <SelectItem value="a">Item A</SelectItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)

  # --- Data display ---
  - label: Avatar
    tagName: Avatar
    category: Data
    snippet: |
        <Avatar>
          <AvatarImage src="https://placehold.co/64" alt="User" />
          <AvatarFallback>CN</AvatarFallback>
        </Avatar>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AvatarImage
    tagName: AvatarImage
    category: Data
    snippet: <AvatarImage src="https://placehold.co/64" alt="User" />
    props:
      - name: src
        type: string
        label: Image URL
      - name: alt
        type: string
        label: Alt text
  - label: AvatarFallback
    tagName: AvatarFallback
    category: Data
    snippet: <AvatarFallback>CN</AvatarFallback>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Table
    tagName: Table
    category: Data
    snippet: |
        <Table>
          <TableCaption>A list of recent invoices.</TableCaption>
          <TableHeader>
            <TableRow>
              <TableHead>Invoice</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Amount</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow>
              <TableCell>INV001</TableCell>
              <TableCell>Paid</TableCell>
              <TableCell className="text-right">$250.00</TableCell>
            </TableRow>
          </TableBody>
        </Table>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TableHeader
    tagName: TableHeader
    category: Data
    snippet: |
        <TableHeader>
          <TableRow>
            <TableHead>Header</TableHead>
          </TableRow>
        </TableHeader>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TableBody
    tagName: TableBody
    category: Data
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
  - label: TableRow
    tagName: TableRow
    category: Data
    snippet: |
        <TableRow>
          <TableCell>Cell</TableCell>
        </TableRow>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TableHead
    tagName: TableHead
    category: Data
    snippet: <TableHead>Header</TableHead>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: TableCell
    tagName: TableCell
    category: Data
    snippet: <TableCell>Cell</TableCell>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: TableCaption
    tagName: TableCaption
    category: Data
    snippet: <TableCaption>Table caption</TableCaption>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Skeleton
    tagName: Skeleton
    category: Data
    snippet: |
        <div className="flex items-center gap-4">
          <Skeleton className="h-12 w-12 rounded-full" />
          <div className="space-y-2">
            <Skeleton className="h-4 w-[200px]" />
            <Skeleton className="h-4 w-[160px]" />
          </div>
        </div>
    props:
      - name: className
        type: string
        label: Class name

  # --- Navigation ---
  - label: Tabs
    tagName: Tabs
    category: Navigation
    snippet: |
        <Tabs defaultValue="account" className="w-[400px]">
          <TabsList>
            <TabsTrigger value="account">Account</TabsTrigger>
            <TabsTrigger value="password">Password</TabsTrigger>
          </TabsList>
          <TabsContent value="account">Account settings.</TabsContent>
          <TabsContent value="password">Password settings.</TabsContent>
        </Tabs>
    props:
      - name: defaultValue
        type: string
        label: Default value
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: TabsList
    tagName: TabsList
    category: Navigation
    snippet: |
        <TabsList>
          <TabsTrigger value="a">Tab A</TabsTrigger>
        </TabsList>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TabsTrigger
    tagName: TabsTrigger
    category: Navigation
    snippet: <TabsTrigger value="a">Tab A</TabsTrigger>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: TabsContent
    tagName: TabsContent
    category: Navigation
    snippet: <TabsContent value="a">Content</TabsContent>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: Breadcrumb
    tagName: Breadcrumb
    category: Navigation
    snippet: |
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbLink href="#">Home</BreadcrumbLink>
            </BreadcrumbItem>
            <BreadcrumbSeparator />
            <BreadcrumbItem>
              <BreadcrumbPage>Current</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
    props:
      - name: children
        type: expression
        label: Content (JSX)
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
        label: Content (JSX)
  - label: BreadcrumbLink
    tagName: BreadcrumbLink
    category: Navigation
    snippet: <BreadcrumbLink href="#">Link</BreadcrumbLink>
    props:
      - name: href
        type: string
        label: URL
      - name: children
        type: expression
        label: Content (JSX)
  - label: Pagination
    tagName: Pagination
    category: Navigation
    snippet: |
        <Pagination>
          <PaginationContent>
            <PaginationItem>
              <PaginationPrevious href="#" />
            </PaginationItem>
            <PaginationItem>
              <PaginationLink href="#" isActive>1</PaginationLink>
            </PaginationItem>
            <PaginationItem>
              <PaginationLink href="#">2</PaginationLink>
            </PaginationItem>
            <PaginationItem>
              <PaginationEllipsis />
            </PaginationItem>
            <PaginationItem>
              <PaginationNext href="#" />
            </PaginationItem>
          </PaginationContent>
        </Pagination>
    props:
      - name: children
        type: expression
        label: Content (JSX)

  # --- Feedback & overlays ---
  - label: Alert
    tagName: Alert
    category: Feedback
    snippet: |
        <Alert>
          <AlertTitle>Heads up!</AlertTitle>
          <AlertDescription>You can add components to your app.</AlertDescription>
        </Alert>
    props:
      - name: variant
        type: string
        label: Variant
        options:
          - { label: Default, value: "default" }
          - { label: Destructive, value: "destructive" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Alert Title
    tagName: AlertTitle
    category: Feedback
    snippet: <AlertTitle>Title</AlertTitle>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Alert Description
    tagName: AlertDescription
    category: Feedback
    snippet: <AlertDescription>Description</AlertDescription>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Progress
    tagName: Progress
    category: Feedback
    snippet: <Progress value={60} />
    props:
      - name: value
        type: number
        label: Value (0-100)
  - label: Accordion
    tagName: Accordion
    category: Feedback
    snippet: |
        <Accordion type="single" collapsible className="w-full">
          <AccordionItem value="item-1">
            <AccordionTrigger>Is it accessible?</AccordionTrigger>
            <AccordionContent>Yes. It adheres to the WAI-ARIA design pattern.</AccordionContent>
          </AccordionItem>
          <AccordionItem value="item-2">
            <AccordionTrigger>Is it styled?</AccordionTrigger>
            <AccordionContent>Yes. It comes with default styles.</AccordionContent>
          </AccordionItem>
        </Accordion>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Single, value: "single" }
          - { label: Multiple, value: "multiple" }
      - name: collapsible
        type: boolean
        label: Collapsible
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: AccordionItem
    tagName: AccordionItem
    category: Feedback
    snippet: |
        <AccordionItem value="item-1">
          <AccordionTrigger>Trigger</AccordionTrigger>
          <AccordionContent>Content</AccordionContent>
        </AccordionItem>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content (JSX)
  - label: AccordionTrigger
    tagName: AccordionTrigger
    category: Feedback
    snippet: <AccordionTrigger>Trigger</AccordionTrigger>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: AccordionContent
    tagName: AccordionContent
    category: Feedback
    snippet: <AccordionContent>Content</AccordionContent>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Collapsible
    tagName: Collapsible
    category: Feedback
    snippet: |
        <Collapsible>
          <CollapsibleTrigger asChild>
            <Button variant="ghost">Toggle</Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <p className="text-sm pt-2">Collapsible content.</p>
          </CollapsibleContent>
        </Collapsible>
    props:
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dialog
    tagName: Dialog
    category: Feedback
    snippet: |
        <Dialog>
          <DialogTrigger asChild>
            <Button>Open dialog</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Edit profile</DialogTitle>
              <DialogDescription>Make changes to your profile here.</DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button type="submit">Save changes</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DialogContent
    tagName: DialogContent
    category: Feedback
    snippet: |
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Title</DialogTitle>
            <DialogDescription>Description</DialogDescription>
          </DialogHeader>
        </DialogContent>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Sheet
    tagName: Sheet
    category: Feedback
    snippet: |
        <Sheet>
          <SheetTrigger asChild>
            <Button variant="outline">Open</Button>
          </SheetTrigger>
          <SheetContent side="right">
            <SheetHeader>
              <SheetTitle>Edit profile</SheetTitle>
              <SheetDescription>Make changes to your profile here.</SheetDescription>
            </SheetHeader>
          </SheetContent>
        </Sheet>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: SheetContent
    tagName: SheetContent
    category: Feedback
    snippet: |
        <SheetContent side="right">
          <SheetHeader>
            <SheetTitle>Title</SheetTitle>
          </SheetHeader>
        </SheetContent>
    props:
      - name: side
        type: string
        label: Side
        options:
          - { label: Top, value: "top" }
          - { label: Right, value: "right" }
          - { label: Bottom, value: "bottom" }
          - { label: Left, value: "left" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Alert Dialog
    tagName: AlertDialog
    category: Feedback
    snippet: |
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="destructive">Delete</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Are you sure?</AlertDialogTitle>
              <AlertDialogDescription>This action cannot be undone.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction>Continue</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Popover
    tagName: Popover
    category: Feedback
    snippet: |
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline">Open</Button>
          </PopoverTrigger>
          <PopoverContent>
            <p className="text-sm">Popover content.</p>
          </PopoverContent>
        </Popover>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: PopoverContent
    tagName: PopoverContent
    category: Feedback
    snippet: |
        <PopoverContent>
          <p className="text-sm">Content</p>
        </PopoverContent>
    props:
      - name: className
        type: string
        label: Class name
      - name: children
        type: expression
        label: Content (JSX)
  - label: Hover Card
    tagName: HoverCard
    category: Feedback
    snippet: |
        <HoverCard>
          <HoverCardTrigger asChild>
            <Button variant="link">@nextjs</Button>
          </HoverCardTrigger>
          <HoverCardContent>
            <p className="text-sm">The React framework, created and maintained by Vercel.</p>
          </HoverCardContent>
        </HoverCard>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Tooltip
    tagName: Tooltip
    category: Feedback
    requires: [TooltipProvider]
    snippet: |
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button variant="outline">Hover</Button>
            </TooltipTrigger>
            <TooltipContent>
              <p>Add to library</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: TooltipContent
    tagName: TooltipContent
    category: Feedback
    snippet: |
        <TooltipContent side="top">
          <p>Tooltip text</p>
        </TooltipContent>
    props:
      - name: side
        type: string
        label: Side
        options:
          - { label: Top, value: "top" }
          - { label: Right, value: "right" }
          - { label: Bottom, value: "bottom" }
          - { label: Left, value: "left" }
      - name: children
        type: expression
        label: Content (JSX)
  - label: Dropdown Menu
    tagName: DropdownMenu
    category: Feedback
    snippet: |
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">Open</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuLabel>My account</DropdownMenuLabel>
            <DropdownMenuSeparator />
            <DropdownMenuItem>Profile</DropdownMenuItem>
            <DropdownMenuItem>Settings</DropdownMenuItem>
            <DropdownMenuItem>Logout</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: DropdownMenuItem
    tagName: DropdownMenuItem
    category: Feedback
    snippet: <DropdownMenuItem>Item</DropdownMenuItem>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: Context Menu
    tagName: ContextMenu
    category: Feedback
    snippet: |
        <ContextMenu>
          <ContextMenuTrigger className="flex h-32 w-full items-center justify-center rounded-md border border-dashed text-sm">
            Right-click here
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Back</ContextMenuItem>
            <ContextMenuItem>Forward</ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem>Reload</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
    props:
      - name: children
        type: expression
        label: Content (JSX)
  - label: ContextMenuItem
    tagName: ContextMenuItem
    category: Feedback
    snippet: <ContextMenuItem>Item</ContextMenuItem>
    props:
      - name: children
        type: expression
        label: Content (JSX)
`;
