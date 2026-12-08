export const PLAIN_HTML_YAML = `name: Plain HTML
# Self-contained: no npm package, no theme provider, no runtime cache.
# Native HTML elements are always available in react-live.
source:
  none: true

# Prop schema used for elements not listed below.
fallbackProps:
  - name: children
    type: expression
    label: Content
  - name: className
    type: string
    label: Class Name
  - name: style
    type: expression
    label: Style Object
  - name: id
    type: string
    label: ID

tokens:
  colors:
    Primary: "#0066cc"
    Secondary: "#6c757d"
    Success: "#28a745"
    Danger: "#dc3545"
    Warning: "#ffc107"
    Info: "#17a2b8"
    Dark: "#212529"
    Light: "#f8f9fa"
  spacing:
    xs: "4px"
    sm: "8px"
    md: "16px"
    lg: "24px"
    xl: "32px"
    "2xl": "48px"
  radii:
    None: "0"
    sm: "2px"
    md: "6px"
    lg: "12px"
    Pill: "9999px"

components:
  # --- Sectioning ---
  - label: div
    tagName: div
    category: Sectioning
    snippet: |
      <div>

      </div>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: section
    tagName: section
    category: Sectioning
    snippet: |
      <section>

      </section>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: article
    tagName: article
    category: Sectioning
    snippet: |
      <article>

      </article>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: aside
    tagName: aside
    category: Sectioning
    snippet: |
      <aside>

      </aside>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: header
    tagName: header
    category: Sectioning
    snippet: |
      <header>

      </header>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: footer
    tagName: footer
    category: Sectioning
    snippet: |
      <footer>

      </footer>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: main
    tagName: main
    category: Sectioning
    snippet: |
      <main>

      </main>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: nav
    tagName: nav
    category: Sectioning
    snippet: |
      <nav>

      </nav>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: figure
    tagName: figure
    category: Sectioning
    snippet: |
      <figure>

      </figure>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: figcaption
    tagName: figcaption
    category: Sectioning
    snippet: |
      <figcaption>

      </figcaption>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: address
    tagName: address
    category: Sectioning
    snippet: |
      <address>

      </address>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: hgroup
    tagName: hgroup
    category: Sectioning
    snippet: |
      <hgroup>

      </hgroup>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"

  # --- Text ---
  - label: h1
    tagName: h1
    category: Text
    snippet: <h1>Heading</h1>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: h2
    tagName: h2
    category: Text
    snippet: <h2>Heading</h2>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: h3
    tagName: h3
    category: Text
    snippet: <h3>Heading</h3>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: h4
    tagName: h4
    category: Text
    snippet: <h4>Heading</h4>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: h5
    tagName: h5
    category: Text
    snippet: <h5>Heading</h5>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: h6
    tagName: h6
    category: Text
    snippet: <h6>Heading</h6>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: p
    tagName: p
    category: Text
    snippet: <p>Paragraph text</p>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: span
    tagName: span
    category: Text
    snippet: <span>Inline text</span>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: blockquote
    tagName: blockquote
    category: Text
    snippet: <blockquote>Quoted text</blockquote>
    props:
      - name: cite
        type: string
        label: "Cite URL"
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: pre
    tagName: pre
    category: Text
    snippet: <pre>  preformatted text</pre>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: code
    tagName: code
    category: Text
    snippet: <code>const x = 1;</code>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: hr
    tagName: hr
    category: Text
    snippet: <hr />
    props:
      - name: className
        type: string
        label: "Class Name"
  - label: br
    tagName: br
    category: Text
    snippet: <br />
    props:
      - name: className
        type: string
        label: "Class Name"
  - label: a
    tagName: a
    category: Text
    snippet: <a href="#">Link text</a>
    props:
      - name: href
        type: string
        label: URL
      - name: target
        type: string
        label: Target
        options:
          - { label: "Same tab", value: "_self" }
          - { label: "New tab", value: "_blank" }
          - { label: Parent, value: "_parent" }
          - { label: Top, value: "_top" }
      - name: rel
        type: string
        label: Rel
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: strong
    tagName: strong
    category: Text
    snippet: <strong>text</strong>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: em
    tagName: em
    category: Text
    snippet: <em>text</em>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: small
    tagName: small
    category: Text
    snippet: <small>text</small>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: mark
    tagName: mark
    category: Text
    snippet: <mark>text</mark>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: del
    tagName: del
    category: Text
    snippet: <del>text</del>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: ins
    tagName: ins
    category: Text
    snippet: <ins>text</ins>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: sub
    tagName: sub
    category: Text
    snippet: <sub>text</sub>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: sup
    tagName: sup
    category: Text
    snippet: <sup>text</sup>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: abbr
    tagName: abbr
    category: Text
    snippet: <abbr title="HyperText Markup Language">HTML</abbr>
    props:
      - name: title
        type: string
        label: Title
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: kbd
    tagName: kbd
    category: Text
    snippet: <kbd>text</kbd>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: samp
    tagName: samp
    category: Text
    snippet: <samp>text</samp>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: var
    tagName: var
    category: Text
    snippet: <var>text</var>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: time
    tagName: time
    category: Text
    snippet: <time dateTime="2026-01-01">Jan 1, 2026</time>
    props:
      - name: dateTime
        type: string
        label: Datetime
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: cite
    tagName: cite
    category: Text
    snippet: <cite>Source</cite>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: q
    tagName: q
    category: Text
    snippet: <q>Inline quote</q>
    props:
      - name: cite
        type: string
        label: "Cite URL"
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"

  # --- Lists ---
  - label: ul
    tagName: ul
    category: Lists
    snippet: |
      <ul>
        <li>Item 1</li>
        <li>Item 2</li>
      </ul>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: ol
    tagName: ol
    category: Lists
    snippet: |
      <ol>
        <li>Item 1</li>
        <li>Item 2</li>
      </ol>
    props:
      - name: type
        type: string
        label: Marker
        options:
          - { label: "1 (decimal)", value: "1" }
          - { label: "a (lower-alpha)", value: "a" }
          - { label: "A (upper-alpha)", value: "A" }
          - { label: "i (lower-roman)", value: "i" }
          - { label: "I (upper-roman)", value: "I" }
      - name: start
        type: number
        label: Start
      - name: reversed
        type: boolean
        label: Reversed
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: li
    tagName: li
    category: Lists
    snippet: <li>List item</li>
    props:
      - name: value
        type: number
        label: Value
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: dl
    tagName: dl
    category: Lists
    snippet: |
      <dl>
        <dt>Term</dt>
        <dd>Definition</dd>
      </dl>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: dt
    tagName: dt
    category: Lists
    snippet: <dt>Term</dt>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: dd
    tagName: dd
    category: Lists
    snippet: <dd>Definition</dd>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"

  # --- Forms ---
  - label: form
    tagName: form
    category: Forms
    snippet: |
      <form>

      </form>
    props:
      - name: action
        type: string
        label: Action
      - name: method
        type: string
        label: Method
        options:
          - { label: GET, value: "get" }
          - { label: POST, value: "post" }
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: label
    tagName: label
    category: Forms
    snippet: <label>Label text</label>
    props:
      - name: htmlFor
        type: string
        label: "For (ID)"
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: input
    tagName: input
    category: Forms
    snippet: <input type="text" placeholder="Enter text..." />
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Text, value: "text" }
          - { label: Password, value: "password" }
          - { label: Email, value: "email" }
          - { label: Number, value: "number" }
          - { label: Tel, value: "tel" }
          - { label: Url, value: "url" }
          - { label: Search, value: "search" }
          - { label: Checkbox, value: "checkbox" }
          - { label: Radio, value: "radio" }
          - { label: Date, value: "date" }
          - { label: Time, value: "time" }
          - { label: datetime-local, value: "datetime-local" }
          - { label: Month, value: "month" }
          - { label: Week, value: "week" }
          - { label: Color, value: "color" }
          - { label: Range, value: "range" }
          - { label: File, value: "file" }
          - { label: Hidden, value: "hidden" }
          - { label: Submit, value: "submit" }
          - { label: Reset, value: "reset" }
          - { label: Button, value: "button" }
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: value
        type: string
        label: Value
      - name: checked
        type: boolean
        label: Checked
      - name: disabled
        type: boolean
        label: Disabled
      - name: required
        type: boolean
        label: Required
      - name: readOnly
        type: boolean
        label: "Read only"
      - name: className
        type: string
        label: "Class Name"
  - label: textarea
    tagName: textarea
    category: Forms
    snippet: <textarea placeholder="Enter text..." rows={4} />
    props:
      - name: name
        type: string
        label: Name
      - name: placeholder
        type: string
        label: Placeholder
      - name: rows
        type: number
        label: Rows
      - name: cols
        type: number
        label: Cols
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: required
        type: boolean
        label: Required
      - name: readOnly
        type: boolean
        label: "Read only"
      - name: className
        type: string
        label: "Class Name"
  - label: select
    tagName: select
    category: Forms
    snippet: |
      <select>
        <option>Option 1</option>
        <option>Option 2</option>
      </select>
    props:
      - name: name
        type: string
        label: Name
      - name: multiple
        type: boolean
        label: Multiple
      - name: size
        type: number
        label: Size
      - name: disabled
        type: boolean
        label: Disabled
      - name: required
        type: boolean
        label: Required
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: option
    tagName: option
    category: Forms
    snippet: <option value="a">Option A</option>
    props:
      - name: value
        type: string
        label: Value
      - name: selected
        type: boolean
        label: Selected
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: optgroup
    tagName: optgroup
    category: Forms
    snippet: |
      <optgroup label="Group">
        <option>Option</option>
      </optgroup>
    props:
      - name: label
        type: string
        label: Label
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: button
    tagName: button
    category: Forms
    snippet: <button>Click me</button>
    props:
      - name: type
        type: string
        label: Type
        options:
          - { label: Button, value: "button" }
          - { label: Submit, value: "submit" }
          - { label: Reset, value: "reset" }
      - name: name
        type: string
        label: Name
      - name: value
        type: string
        label: Value
      - name: disabled
        type: boolean
        label: Disabled
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: fieldset
    tagName: fieldset
    category: Forms
    snippet: |
      <fieldset>
        <legend>Legend</legend>

      </fieldset>
    props:
      - name: disabled
        type: boolean
        label: Disabled
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: legend
    tagName: legend
    category: Forms
    snippet: <legend>Legend</legend>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: datalist
    tagName: datalist
    category: Forms
    snippet: |
      <datalist id="opts">
        <option value="A" />
        <option value="B" />
      </datalist>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: output
    tagName: output
    category: Forms
    snippet: <output name="result">0</output>
    props:
      - name: htmlFor
        type: string
        label: "For (ID)"
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: progress
    tagName: progress
    category: Forms
    snippet: <progress value={60} max={100} />
    props:
      - name: value
        type: number
        label: Value
      - name: max
        type: number
        label: Max
      - name: className
        type: string
        label: "Class Name"
  - label: meter
    tagName: meter
    category: Forms
    snippet: <meter value={0.6} min={0} max={1} />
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
      - name: low
        type: number
        label: Low
      - name: high
        type: number
        label: High
      - name: optimum
        type: number
        label: Optimum
      - name: className
        type: string
        label: "Class Name"

  # --- Media ---
  - label: img
    tagName: img
    category: Media
    snippet: <img src="https://placehold.co/300x200" alt="Placeholder" />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: alt
        type: string
        label: "Alt text"
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: loading
        type: string
        label: Loading
        options:
          - { label: Lazy, value: "lazy" }
          - { label: Eager, value: "eager" }
      - name: className
        type: string
        label: "Class Name"
  - label: picture
    tagName: picture
    category: Media
    snippet: |
      <picture>
        <source srcSet="image.webp" type="image/webp" />
        <img src="image.jpg" alt="" />
      </picture>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: source
    tagName: source
    category: Media
    snippet: <source src="video.webm" type="video/webm" />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: srcSet
        type: string
        label: Srcset
      - name: type
        type: string
        label: Type
      - name: media
        type: string
        label: Media
      - name: className
        type: string
        label: "Class Name"
  - label: video
    tagName: video
    category: Media
    snippet: <video src="movie.mp4" controls width={480} />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: controls
        type: boolean
        label: Controls
      - name: autoPlay
        type: boolean
        label: Autoplay
      - name: loop
        type: boolean
        label: Loop
      - name: muted
        type: boolean
        label: Muted
      - name: poster
        type: string
        label: "Poster URL"
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: audio
    tagName: audio
    category: Media
    snippet: <audio src="sound.mp3" controls />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: controls
        type: boolean
        label: Controls
      - name: autoPlay
        type: boolean
        label: Autoplay
      - name: loop
        type: boolean
        label: Loop
      - name: muted
        type: boolean
        label: Muted
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: track
    tagName: track
    category: Media
    snippet: <track src="subs.vtt" kind="subtitles" srcLang="en" label="English" />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: kind
        type: string
        label: Kind
        options:
          - { label: Subtitles, value: "subtitles" }
          - { label: Captions, value: "captions" }
          - { label: Descriptions, value: "descriptions" }
          - { label: Chapters, value: "chapters" }
          - { label: Metadata, value: "metadata" }
      - name: srcLang
        type: string
        label: "Source language"
      - name: label
        type: string
        label: Label
      - name: className
        type: string
        label: "Class Name"
  - label: iframe
    tagName: iframe
    category: Media
    snippet: <iframe src="https://example.com" title="Embed" width={480} height={320} />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: title
        type: string
        label: Title
      - name: loading
        type: string
        label: Loading
        options:
          - { label: Lazy, value: "lazy" }
          - { label: Eager, value: "eager" }
      - name: className
        type: string
        label: "Class Name"
  - label: canvas
    tagName: canvas
    category: Media
    snippet: <canvas width={300} height={150} />
    props:
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: svg
    tagName: svg
    category: Media
    snippet: |
      <svg width={48} height={48} viewBox="0 0 24 24">
        <circle cx="12" cy="12" r="10" />
      </svg>
    props:
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: viewBox
        type: string
        label: viewBox
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: embed
    tagName: embed
    category: Media
    snippet: <embed src="file.pdf" type="application/pdf" width={480} height={320} />
    props:
      - name: src
        type: string
        label: "Source URL"
      - name: type
        type: string
        label: Type
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: className
        type: string
        label: "Class Name"
  - label: object
    tagName: object
    category: Media
    snippet: <object data="file.pdf" type="application/pdf" width={480} height={320} />
    props:
      - name: data
        type: string
        label: "Data URL"
      - name: type
        type: string
        label: Type
      - name: width
        type: number
        label: Width
      - name: height
        type: number
        label: Height
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: map
    tagName: map
    category: Media
    snippet: |
      <map name="imgmap">
        <area shape="rect" coords="0,0,100,100" href="#" alt="" />
      </map>
    props:
      - name: name
        type: string
        label: Name
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: area
    tagName: area
    category: Media
    snippet: <area shape="rect" coords="0,0,100,100" href="#" alt="Region" />
    props:
      - name: shape
        type: string
        label: Shape
        options:
          - { label: Rect, value: "rect" }
          - { label: Circle, value: "circle" }
          - { label: Poly, value: "poly" }
          - { label: Default, value: "default" }
      - name: coords
        type: string
        label: Coords
      - name: href
        type: string
        label: URL
      - name: alt
        type: string
        label: "Alt text"
      - name: className
        type: string
        label: "Class Name"

  # --- Tables ---
  - label: table
    tagName: table
    category: Tables
    snippet: |
      <table>
        <thead>
          <tr><th>Header</th></tr>
        </thead>
        <tbody>
          <tr><td>Cell</td></tr>
        </tbody>
      </table>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: thead
    tagName: thead
    category: Tables
    snippet: |
      <thead>
        <tr><th>Header</th></tr>
      </thead>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: tbody
    tagName: tbody
    category: Tables
    snippet: |
      <tbody>
        <tr><td>Cell</td></tr>
      </tbody>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: tfoot
    tagName: tfoot
    category: Tables
    snippet: |
      <tfoot>
        <tr><td>Footer</td></tr>
      </tfoot>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: tr
    tagName: tr
    category: Tables
    snippet: |
      <tr>
        <td>Cell</td>
      </tr>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: th
    tagName: th
    category: Tables
    snippet: <th scope="col">Header</th>
    props:
      - name: scope
        type: string
        label: Scope
        options:
          - { label: Col, value: "col" }
          - { label: Row, value: "row" }
          - { label: Colgroup, value: "colgroup" }
          - { label: Rowgroup, value: "rowgroup" }
      - name: colSpan
        type: number
        label: "Col span"
      - name: rowSpan
        type: number
        label: "Row span"
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: td
    tagName: td
    category: Tables
    snippet: <td>Cell</td>
    props:
      - name: colSpan
        type: number
        label: "Col span"
      - name: rowSpan
        type: number
        label: "Row span"
      - name: headers
        type: string
        label: Headers
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: caption
    tagName: caption
    category: Tables
    snippet: <caption>Table caption</caption>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: colgroup
    tagName: colgroup
    category: Tables
    snippet: <colgroup span={2}></colgroup>
    props:
      - name: span
        type: number
        label: Span
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: col
    tagName: col
    category: Tables
    snippet: <col span={1} />
    props:
      - name: span
        type: number
        label: Span
      - name: className
        type: string
        label: "Class Name"

  # --- Interactive ---
  - label: details
    tagName: details
    category: Interactive
    snippet: |
      <details>
        <summary>Summary</summary>
        <p>Details content</p>
      </details>
    props:
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: summary
    tagName: summary
    category: Interactive
    snippet: <summary>Summary</summary>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: dialog
    tagName: dialog
    category: Interactive
    snippet: |
      <dialog open>
        <p>Dialog content</p>
      </dialog>
    props:
      - name: open
        type: boolean
        label: Open
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: menu
    tagName: menu
    category: Interactive
    snippet: |
      <menu>
        <li>Item</li>
      </menu>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: data
    tagName: data
    category: Interactive
    snippet: <data value="42">Forty-two</data>
    props:
      - name: value
        type: string
        label: Value
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: template
    tagName: template
    category: Interactive
    snippet: |
      <template>

      </template>
    props:
      - name: children
        type: expression
        label: Content
      - name: className
        type: string
        label: "Class Name"
  - label: wbr
    tagName: wbr
    category: Interactive
    snippet: <wbr />
    props:
      - name: className
        type: string
        label: "Class Name"
`;
