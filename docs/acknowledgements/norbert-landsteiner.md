# Correspondence with Norbert Landsteiner

| Field | Value |
| --- | --- |
| From | Norbert Landsteiner <n.landsteiner@masswerk.at> |
| To | Alexei Eskenazi <alexei.eskenazi@gmail.com> |
| Date | Thu, 05 Nov 2026 07:05:03 +0100 |
| Subject | Re: Google60 and yaPDP — thank you and a permission request |
| Message-ID | <d09ef9f2d76fb5155b750811ed3e24bc@masswerk.at> |

Norbert Landsteiner created [Google60](https://www.masswerk.at/google60/), an
interactive recreation of a vintage computing environment. In his
correspondence, he explained the design compromises behind Google60 — the goal
was not always literal mechanical accuracy, but conveying a convincing
impression of using an earlier computing system — and explicitly granted
permission to use his script or parts of it, including in a museum context.

## Reply

Dear Alexei,

first, many thanks for writing me, you're welcome!

I think, the main reason why Google60 worked that well was that there was still
the public Web Google Search API. One crucial problem with vintage computing for
a broader audience is the question what we should do with this and what any of
this even means. Now, everybody knows how to search, this is an open ended
experience, and querying some kind of database doesn't feel totally out of place
for these machines. Otherwise, we would need to learn some basic OS commands,
learn how to use an application, and if it isn't something like Sketchpad on the
TX-0, we don't really what to do with this without a cause or a reason to use
this, in the first place. Meaning, we won't really use it. Web search solved all
these issues at once, and it transferred the focus from the task and how to
accomplish it to the presentation.

Speaking of the presentation, there were some compromises made. E.g., the
punchcard input works really more like an HTML input field and not like a card
punch (it's really the wrong parts that move, and the keyboard is more like the
one of a Teletype, because finding one's way on the real thing and its modes may
be another road block), but it still conveys a mechanical feel. So the focus is
more on transposing the impression and not so much on accuracy of the historic
presentation. The same goes for the printer font, which is meant to look
somewhat akin to an IBM high speed printer, but also is much narrower to fit the
purpose (and frankly, I didn't feel like coming up with entirely new font from
scratch for this.) Also, a real printer would probably just result in a staple
of fan folds, while we really want to see the process in progress and then
directly interact with this by scrolling, so it's really more like a Teletype
that somehow features a printer-like font. Or, we can't render entire vacuum
colons on the screen, so we get some mechanical tension roller action for the
tape unit, etc. Still, we fill in those details with something that we deem
appropriate for this kind of presentation and its purpose, which probably does
the "magic".

Regarding the script or parts of this, I'm glad if this lives on, especially, if
it's for a museum and/or in the context of this. Feel free to use them.

Best regards,
Norbert

## Original message

On 05.11.2026 05:25, Alexei Eskenazi wrote:

Dear Norbert,

I first came across your projects more than a dozen years ago, and they made a
tremendous impression on me. What I found particularly remarkable was the way
they recreated not just the appearance of vintage computers, but the atmosphere
and experience of using them — the feeling of actually stepping into another
era.

So, when I started working on yaPDP, a browser-based PDP-11 emulator, I
remembered your work. Google60 was one of the projects that came to mind
immediately, and it became an important source of inspiration for yaPDP.

I have recently released version 0.4.0, and is now being prepared for
installation as a permanent exhibit at the Yandex Museum.

Your Google60 implementation was also an important technical reference. When
developing the printer emulation in yaPDP, I used some of the ideas and
structural approaches from Google60 as a starting point, while developing the
actual device emulation for DEC peripherals.

Some parts of the original printing logic and animation structure also found
their way into the resulting implementation, although they have since been
substantially modified and extended.

This eventually grew into a separate printer subsystem supporting the Teletype
Model 33 ASR and the DEC LP11 line printer, with their distinct operating
characteristics and paper-handling mechanisms.

I have retained an explicit acknowledgment of Google60 and your work in the
source code.

The project is published on GitHub under the MIT license:
<https://github.com/amesk/yaPDP>

The adapted printer implementation can be found here:
<https://github.com/amesk/yaPDP/blob/master/src/g60printer.js>

I would like to ask for your permission to incorporate the ideas and structural
approaches from your Google60 implementation into yaPDP, and to continue using
and developing them in the project's browser and desktop builds, as well as in
the planned museum installation and future releases.

I understand that Google60 is published with an all-rights-reserved notice, so I
do not want to assume that the original code can be redistributed under yaPDP's
MIT license. If you are willing to grant permission, I would be happy to follow
any attribution requirements or licensing terms you consider appropriate. I
would also be glad to discuss a separate license if that is preferable.

Thank you again for your work. It is quite special to realize that a project I
admired so many years ago has now become part of something I have been building
myself.

Best regards,
Alexei

---

- Original email: [norbert-landsteiner.eml](./norbert-landsteiner.eml)
- Back to the index: [README.md](./README.md)
