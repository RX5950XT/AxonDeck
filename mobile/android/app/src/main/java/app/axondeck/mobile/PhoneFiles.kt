package app.axondeck.mobile

import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.provider.MediaStore.Files.FileColumns
import android.provider.MediaStore
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** 找手機裡的檔案與照片、一段一段交給電腦。要「所有檔案」的權限。 */
class PhoneFiles(private val context: Context) {
    fun find(query: String, kind: String, limit: Int): JSONArray {
        val type = mapOf("photo" to FileColumns.MEDIA_TYPE_IMAGE, "video" to FileColumns.MEDIA_TYPE_VIDEO, "audio" to FileColumns.MEDIA_TYPE_AUDIO)[kind]
        // 檔名和資料夾都比；% 和 _ 是萬用字元，要跳脫
        val like = "%${query.trim().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")}%"
        val where = listOfNotNull("${FileColumns.MIME_TYPE} IS NOT NULL", type?.let { "${FileColumns.MEDIA_TYPE} = $it" }, if (query.isBlank()) null else "${FileColumns.DATA} LIKE ? ESCAPE '\\'")
        val ask = Bundle().apply {
            putString(ContentResolver.QUERY_ARG_SQL_SELECTION, where.joinToString(" AND "))
            if (query.isNotBlank()) putStringArray(ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, arrayOf(like))
            putString(ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "${FileColumns.DATE_MODIFIED} DESC")
            putInt(ContentResolver.QUERY_ARG_LIMIT, limit)
        }
        val out = JSONArray()
        context.contentResolver.query(MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL), arrayOf(FileColumns.DATA, FileColumns.SIZE, FileColumns.DATE_MODIFIED), ask, null)?.use { row ->
            while (row.moveToNext()) out.put(JSONObject().put("path", row.getString(0)).put("size", row.getLong(1)).put("time", TIME.format(Instant.ofEpochSecond(row.getLong(2)).atZone(ZoneId.systemDefault()))))
        }
        return out
    }

    fun read(path: String, at: Long): JSONObject {
        val file = File(path).canonicalFile
        // 只給使用者自己的檔案；App 自己存的配對金鑰不在這裡面
        if (!file.path.startsWith("/storage/")) throw Refused("只能拿手機儲存空間裡的檔案")
        if (!file.isFile) throw Refused("手機裡沒有這個檔案：$path")
        if (file.length() > MAX) throw Refused("檔案超過 200 MB，傳不過去")
        val bytes = RandomAccessFile(file, "r").use { source ->
            source.seek(at.coerceAtLeast(0))
            ByteArray(minOf(PART, (source.length() - at).coerceAtLeast(0)).toInt()).also(source::readFully)
        }
        return JSONObject().put("name", file.name).put("size", file.length()).put("data", Base64.encodeToString(bytes, Base64.NO_WRAP))
    }

    private companion object {
        const val PART = 512L * 1024
        const val MAX = 200L * 1024 * 1024
        val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
    }
}
