require('./config');
const cloudinary = require('cloudinary').v2;

module.exports = (mimeMap) => ({
    _handleFile(req, file, cb) {
        const ext = mimeMap[file.mimetype] || 'bin';
        const id = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
        const type = file.mimetype.startsWith('image/') ? 'image'
            : file.mimetype.startsWith('video/') ? 'video' : 'raw';
        const stream = cloudinary.uploader.upload_stream(
            { folder: 'gtalklite', resource_type: type, public_id: type === 'raw' ? `${id}.${ext}` : id },
            (err, result) => (err ? cb(err) : cb(null, { filename: `${id}.${ext}`, size: result.bytes, path: '' }))
        );
        file.stream.pipe(stream);
    },
    _removeFile(req, file, cb) { cb(null); }
});