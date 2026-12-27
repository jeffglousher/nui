# CBOR and CDDL fixtures

Run `npx vitest run src/utils/cbor/rfc.test.ts` from `frontend`. All reference
examples run offline. Appendix A tests are grouped by type. The Ruby corpus
compares validation outcomes. The IETF cases exercise Fields and Text together.

## Sources

* [CBOR Appendix A](https://github.com/cbor/test-vectors/blob/aba89b653e484bc8573c22f3ff35641d79dfd8c1/appendix_a.json)
  supplies all 82 byte sequences, their base64 and hexadecimal spellings and
  the generic round-trip flags. The local table adds CDDL types and expected
  NUI JSON values. Its input text preserves the original number literals
  (including negative zero and integers beyond JavaScript's safe range).
  [RFC 8949 section 3.3](https://www.rfc-editor.org/rfc/rfc8949.html#section-3.3)
  reserves simple values 24 through 31, so the older `f818` example must fail.
* [CBOR Working Group examples](https://github.com/cbor-wg/cddl/blob/b7197ee9d176a5c61c49ca6c001e8f756bb8ee39/cddl-examples.md)
  supply all five CDDL blocks and three data blocks, grouped by example.
  The original reputation data exceeds float16 precision. The image data
  tags the URL while the schemas unwrap it. Tests check the original failures
  before exercising compatible variations.
* [Carsten Bormann's cddl gem 0.12.14](https://rubygems.org/gems/cddl/versions/0.12.14)
  supplies 266 fixed validation cases across 63 schemas from `test/test-cddl.rb`.
  The package SHA-256 is `6a2f33a7e8983ea79c215ccdfb803adeed0e58bac757c57e6909b5173413029d`.
  Ruby literals, tags and binary strings are transcribed as diagnostic notation.
  Large powers of two are expanded using BigInt. The Ruby expectations remain
  in the fixture. The test lists the exact differences observed when validating
  CBOR bytes. A change in either direction requires review. Random generation,
  Ruby implementation tests and standalone schema files are outside this table.

## IETF examples

`ietf.json` contains selected examples and CDDL excerpts from the RFC Editor
text editions. Keys such as `8428:191` identify the RFC and first source line.
Identical records share one entry. Comments and indentation are shortened.

* [RFC 8428](https://www.rfc-editor.org/rfc/rfc8428) supplies the SenML
  schemas and section 6 wire bytes. The packs also cover
  [RFC 8790](https://www.rfc-editor.org/rfc/rfc8790) and
  [RFC 9193](https://www.rfc-editor.org/rfc/rfc9193). XML records are
  transcribed as JSON. Streaming prefixes are closed, a trailing comma is
  removed and the illustrative PNG placeholder becomes empty binary data.
* [RFC 7807](https://www.rfc-editor.org/rfc/rfc7807) and
  [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) supply the HTTP problems.
  [RFC 9290](https://www.rfc-editor.org/rfc/rfc9290) supplies the compact
  schema, extension examples, tag 38 bytes and tunnel.
* [RFC 8610](https://www.rfc-editor.org/rfc/rfc8610) and
  [RFC 9165](https://www.rfc-editor.org/rfc/rfc9165) provide groups, controls
  and equivalent notation. Locally chosen inputs exercise schema-only figures.
  Other cases cover [RFC 9090](https://www.rfc-editor.org/rfc/rfc9090) OIDs,
  [RFC 9682](https://www.rfc-editor.org/rfc/rfc9682) escapes and tag ranges,
  and [RFC 9741](https://www.rfc-editor.org/rfc/rfc9741) control operators.
  The tests require warnings for controls the validator skips.

## Working group code components

Copyright (c) 2019 IETF Trust and the persons identified as authors of the code.
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice,
   this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

## Ruby cddl examples (MIT)

Copyright (c) Carsten Bormann

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
