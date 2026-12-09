import {initMobiFile} from '@lingo-reader/mobi-parser';
import {zipSync, strToU8} from 'fflate';

const xml = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[c]);

async function xhtml(html, entries, manifest, chapterIndex) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.querySelectorAll('script, iframe, object, embed, form, meta, link, base').forEach(node => node.remove());
  // Copy image resources into the EPUB while the MOBI parser's blob URLs are alive.
  let number = 0;
  for (const image of doc.querySelectorAll('img[src]')) {
    const url = image.getAttribute('src') || '';
    if (!url.startsWith('blob:')) continue;
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Image unavailable');
      const blob = await response.blob();
      const media = {
        'image/jpeg': ['jpg', 'image/jpeg'], 'image/png': ['png', 'image/png'],
        'image/gif': ['gif', 'image/gif'], 'image/svg+xml': ['svg', 'image/svg+xml'],
      }[blob.type];
      if (!media || blob.size > 10 * 1024 * 1024) {
        image.removeAttribute('src');
        continue;
      }
      const id = 'img-' + chapterIndex + '-' + (++number);
      const fileName = id + '.' + media[0];
      entries['OEBPS/' + fileName] = new Uint8Array(await blob.arrayBuffer());
      manifest.push('<item id="' + id + '" href="' + fileName +
        '" media-type="' + media[1] + '"/>');
      image.setAttribute('src', fileName);
    } catch {
      image.removeAttribute('src');
    }
  }
  doc.querySelectorAll('*').forEach(node => {
    for (const attr of [...node.attributes]) {
      if (/^on/i.test(attr.name) || attr.name === 'srcdoc') node.removeAttribute(attr.name);
      if (['src', 'href', 'xlink:href'].includes(attr.name) &&
          /^(?:https?:|javascript:|file:|blob:)/i.test(attr.value.trim())) node.removeAttribute(attr.name);
    }
  });
  return [...doc.body.childNodes].map(node => new XMLSerializer().serializeToString(node)).join('') || '<p> </p>';
}

function makeZip(entries) {
  const files = {
    mimetype: [strToU8('application/epub+zip'), {level: 0}],
    'META-INF/container.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">' +
      '<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>' +
      '</rootfiles></container>'),
    ...entries,
  };
  return zipSync(files, {level: 6});
}

export async function mobiToEpub(file) {
  if (file.size > 25 * 1024 * 1024) throw new Error('mobi-size');
  let mobi;
  try {
    mobi = await initMobiFile(file);
    const spine = mobi.getSpine();
    if (!spine?.length) throw new Error('mobi-empty');
    const metadata = mobi.getMetadata() ?? {};
    const title = metadata.title?.trim() || file.name.replace(/\.mobi$/i, '');
    const id = metadata.identifier || crypto.randomUUID();
    const chapters = [];
    const manifest = [];
    const spineRefs = [];
    const ncxPoints = [];
    const entries = {};

    for (const [index, chapter] of spine.entries()) {
      const loaded = mobi.loadChapter(chapter.id);
      if (!loaded?.html) continue;
      const name = 'chapter-' + String(index + 1).padStart(4, '0') + '.xhtml';
      const chapterId = 'ch' + index;
      const body = await xhtml(loaded.html, entries, manifest, index);
      entries['OEBPS/' + name] = strToU8(
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>' +
        xml(title) + '</title></head><body>' + body + '</body></html>');
      manifest.push('<item id="' + chapterId + '" href="' + name + '" media-type="application/xhtml+xml"/>');
      spineRefs.push('<itemref idref="' + chapterId + '"/>');
      ncxPoints.push('<navPoint id="nav' + index + '" playOrder="' + (index + 1) + '"><navLabel><text>' +
        xml('Part ' + (index + 1)) + '</text></navLabel><content src="' + name + '"/></navPoint>');
      chapters.push(name);
    }
    if (!chapters.length) throw new Error('mobi-empty');
    entries['OEBPS/toc.ncx'] = strToU8('<?xml version="1.0" encoding="UTF-8"?>' +
      '<!DOCTYPE ncx PUBLIC "-//NISO//DTD ncx 2005-1//EN" "http://www.daisy.org/z3986/2005/ncx-2005-1.dtd">' +
      '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">' +
      '<head><meta name="dtb:uid" content="' + xml(id) + '"/></head><docTitle><text>' +
      xml(title) + '</text></docTitle><navMap>' + ncxPoints.join('') + '</navMap></ncx>');
    entries['OEBPS/content.opf'] = strToU8('<?xml version="1.0" encoding="UTF-8"?>' +
      '<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="bookid">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
      '<dc:identifier id="bookid">' + xml(id) + '</dc:identifier>' +
      '<dc:title>' + xml(title) + '</dc:title>' +
      '<dc:language>' + xml(metadata.language || 'und') + '</dc:language>' +
      (Array.isArray(metadata.author) ? metadata.author : metadata.author ? [metadata.author] : []).map(author => '<dc:creator>' + xml(author) + '</dc:creator>').join('') +
      '</metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      manifest.join('') + '</manifest><spine toc="ncx">' + spineRefs.join('') + '</spine></package>');

    const bytes = makeZip(entries);
    if (bytes.byteLength > 25 * 1024 * 1024) throw new Error('mobi-size');
    return new File([bytes], file.name.replace(/\.mobi$/i, '') + '.epub',
      {type: 'application/epub+zip', lastModified: file.lastModified});
  } catch (error) {
    if (error.message === 'mobi-size') throw error;
    throw new Error('mobi-convert', {cause: error});
  } finally {
    mobi?.destroy();
  }
}
