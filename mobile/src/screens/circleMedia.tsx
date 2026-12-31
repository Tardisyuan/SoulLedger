/**
 * 朋友圈帖子图片:动态流与帖子里的方格、全屏查看、写帖子时的上传格。
 *
 * - 方格(`MediaGrid`):1 张一大格;2–4 张两列;5–9 张三列。方角,细线框,不圆角
 *   (theme.ts `radius.none`)——与审核后台 C-08 的 MediaTile 同一个样子。
 * - 地址是服务器签给当前灵魂的短时路径(约一小时),经 `mediaUrl` 接到 API 的主机上;
 *   过期或帖子被隐藏后取不到,格子里写「图片加载失败」,不留一个空白。
 * - 画图用 expo-image(原生模块:加它之后 dev client 要重建,`expo start --clear` 不够)。
 *   缓存按图的 id 记(`postImageSource`),不按地址:签名里带时间戳(TimestampSigner),
 *   同一张图每次刷新动态流都换一个地址,按地址缓存等于每次都重新下载、磁盘里堆一份份副本。
 *   图的 id 是 UUID、文件上传后不再改,所以 id 足以代表内容。已缓存的图地址过期后照样显示;
 *   从没取到过的才落到「图片加载失败」。
 * - 上传(`ComposeMediaTray`):一张一个请求,各自的进度与失败;失败的可重试或移除。
 *   传之前先在本机压缩(`compressForUpload`:长边 2048、JPEG 0.85)。expo-image-manipulator 是
 *   原生模块:加它之后 dev client 要重新构建(`npx expo run:ios` / `run:android`),旧的 dev client 里没有它。
 *   发出按钮在还有图在传、或有图没传上去时不可用 —— 见 ComposePostScreen。
 */
import { mediaGridColumns, mediaUrl, SOUL_POST_MEDIA_MAX, type PostMedia } from "@soulledger/core/api/soul-social";
import type { useSoulMediaUploads } from "@soulledger/core/hooks/useSoulMediaUploads";
import { Image, type ImageSource } from "expo-image";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import * as ImagePicker from "expo-image-picker";
import { useEffect, useState } from "react";
import { StyleSheet, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon } from "@soulledger/mobile-ui/src/emblems";
import { useI18n } from "@soulledger/mobile-ui/src/i18n";
import { fileField } from "@soulledger/mobile-ui/src/platform";
import { AlertTxt, FadeModal, PhotoPager, Txt, thumbRef, useFrontPhoto, useLayout, useReducedMotion, useTheme, Press } from "@soulledger/mobile-ui/src/ui";
import { motion, radius, GONE_OPACITY, typeScale } from "@soulledger/mobile-ui/src/theme";

const GAP = 3;
/** 远端图载入时的淡入(只动透明度);减弱动态效果时为 0。与 ui.tsx 的 FadeIn 同一个时长(`motion.fade`)。 */
const FADE_MS = motion.fade;

/** 帖子图的来源:签名地址取图,缓存按图的 id(见文件头)。 */
export function postImageSource(m: PostMedia): ImageSource {
  return { uri: mediaUrl(m.url), cacheKey: `post-media:${m.id}` };
}

/** 列数:1 张一大格,2–4 张两列,5–9 张三列(与审核后台同一条规则,定义在 core)。 */
export const gridColumns = mediaGridColumns;

/** 内容宽度:屏宽减两侧留白。测试环境里没有 onLayout,所以不靠它。 */
function useContentWidth(): number {
  const { width } = useWindowDimensions();
  const { gutter } = useLayout();
  return Math.max(0, width - 2 * gutter);
}

function Tile({
  source,
  size,
  label,
  testID,
  fade,
  onPress,
  thumb,
}: {
  source: ImageSource;
  size: number;
  label: string;
  testID: string;
  fade: number;
  onPress?: () => void;
  /** The key a viewer closes back onto (第六十批 P6, `thumbRef`). */
  thumb?: string;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const [broken, setBroken] = useState(false);
  return (
    <Press
      ref={thumb ? thumbRef(thumb) : undefined}
      dim
      testID={testID}
      accessibilityRole={onPress ? "imagebutton" : "image"}
      accessibilityLabel={label}
      disabled={!onPress}
      onPress={onPress}
      style={[styles.tile, { width: size, height: size, borderColor: t.hair, backgroundColor: t.s2 }]}
    >
      {broken ? (
        <Txt testID={`${testID}-broken`} variant="caption" tone="subtle" style={styles.broken}>
          {tr("soul_app.circle.media.load_failed")}
        </Txt>
      ) : (
        <Image source={source} style={styles.fill} contentFit="cover" cachePolicy="memory-disk" transition={fade} onError={() => setBroken(true)} />
      )}
    </Press>
  );
}

/** 帖子的图片方格。`onOpen(i)` 打开全屏查看。 */
export function MediaGrid({ media, onOpen, testID = "media-grid" }: { media: PostMedia[]; onOpen: (index: number) => void; testID?: string }) {
  const { t: tr } = useI18n();
  const width = useContentWidth();
  const fade = useReducedMotion() ? 0 : FADE_MS;
  if (!media.length) return null;
  const cols = gridColumns(media.length);
  const size = cols === 1 ? Math.round((width * 2) / 3) : Math.floor((width - GAP * (cols - 1)) / cols);
  return (
    // `grid`, not the composer's `count`: a published post has no "out of 9".
    <View testID={testID} accessibilityLabel={tr("soul_app.circle.media.grid", { n: String(media.length) })} style={[styles.grid, { width: cols === 1 ? size : width }]}>
      {media.map((m, i) => (
        <Tile
          key={m.id}
          testID={`${testID}-tile-${i}`}
          source={postImageSource(m)}
          size={size}
          fade={fade}
          label={tr("soul_app.circle.media.image", { i: String(i + 1) })}
          onPress={() => onOpen(i)}
          thumb={`post:${m.id}`}
        />
      ))}
    </View>
  );
}

/** 全屏查看:左右翻页,顶上是「图片 i / n」与关闭。 */
export function MediaViewer({ media, index, onClose }: { media: PostMedia[]; index: number | null; onClose: () => void }) {
  // 第六十批 P6: closing shrinks back onto the tile of the picture in front (`MediaGrid`'s `thumb`).
  const { closeTo, closeFrom, setFront, framePhoto } = useFrontPhoto("post");
  return (
    <FadeModal visible={index !== null} onRequestClose={onClose} closeTo={closeTo} closeFrom={closeFrom}>
      {/* 以打开的那一张为 key:每次打开都从被点的那张开始,计数与页一致。 */}
      {index !== null ? <ViewerPages key={index} media={media} start={index} onClose={onClose} onFront={setFront} framePhoto={framePhoto} /> : null}
    </FadeModal>
  );
}

type FramePhoto = ReturnType<typeof useFrontPhoto>["framePhoto"];

function ViewerPages({ media, start, onClose, onFront, framePhoto }: { media: PostMedia[]; start: number; onClose: () => void; onFront: (id: string | null) => void; framePhoto: FramePhoto }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { width, height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [current, setCurrent] = useState(start);
  const frontId = media[current]?.id == null ? null : String(media[current].id);
  useEffect(() => onFront(frontId), [onFront, frontId]);
  const fade = useReducedMotion() ? 0 : FADE_MS;
  return (
    <View testID="media-viewer" style={[styles.viewer, { backgroundColor: t.s0, paddingTop: insets.top }]}>
      <View style={[styles.viewerBar, { borderBottomColor: t.hair }]}>
        <Txt testID="media-viewer-counter" variant="value" tone="muted">
          {tr("soul_app.circle.media.viewer", { i: String(current + 1), n: String(media.length) })}
        </Txt>
        <Press testID="media-viewer-close" accessibilityRole="button" accessibilityLabel={tr("soul_app.circle.media.close")} onPress={onClose} hitSlop={13}>
          <Icon name="close" size={18} color={t.ink} />
        </Press>
      </View>
      {/* PhotoPager keeps the index inside the list; this viewer alone did not, so an offset past the last page could count 「4 / 3」. */}
      <PhotoPager
        testID="media-viewer-pages"
        items={media}
        start={start}
        keyOf={(m) => String(m.id)}
        onIndex={setCurrent}
        onClose={onClose}
        renderPage={(m, i) => (
          <View ref={framePhoto(String(m.id)).attach}>
            <Image
              onLoad={framePhoto(String(m.id)).onLoad}
              testID={`media-viewer-image-${i}`}
              accessibilityLabel={tr("soul_app.circle.media.viewer", { i: String(i + 1), n: String(media.length) })}
              source={postImageSource(m)}
              contentFit="contain"
              cachePolicy="memory-disk"
              transition={fade}
              style={{ width, height: height - insets.top - insets.bottom - 48 }}
            />
          </View>
        )}
      />
    </View>
  );
}

// ── 写帖子 ─────────────────────────────────────────────────────────────

/** 图库里选出的一张:上传用它的 uri,名字与类型只是给 multipart 的,服务器不信它们。 */
export type PickedImage = { uri: string; name: string; type: string };

/** 上传前把长边缩到这么多像素以内(2026-09-26 产品定)。服务器的限制不变,这只是让多数图远在它之内。 */
export const UPLOAD_LONG_EDGE = 2048;
export const UPLOAD_JPEG_QUALITY = 0.85;

/**
 * 上传前压缩:长边超过 2048 就等比缩到 2048,然后**一律**重新编码成 JPEG(质量 0.85)。
 * 不留 PNG(产品给的两个选项里取「只出 JPEG」):带透明的 PNG 透明处会被铺底,朋友圈是照片为主,
 * 为少数贴图去判透明不值得。
 * 尺寸取解码后的图(不信图库报的宽高:那可能是旋转之前的)。
 * 压缩失败(格式解不开之类)就传原图 —— 服务器照旧校验,能不能收由它说。
 */
export async function compressForUpload(image: PickedImage): Promise<PickedImage> {
  return (await compressWithSize(image)).file;
}

/** 同上,并带回压缩后的像素尺寸(解不开、传原图时没有)。书信的发送中气泡在服务器回话之前就要按比例画。 */
export async function compressWithSize(image: PickedImage): Promise<{ file: PickedImage; width?: number; height?: number }> {
  try {
    const decoded = await ImageManipulator.manipulate(image.uri).renderAsync();
    const long = Math.max(decoded.width, decoded.height);
    const fitted =
      long > UPLOAD_LONG_EDGE
        ? await ImageManipulator.manipulate(decoded)
            .resize(decoded.width >= decoded.height ? { width: UPLOAD_LONG_EDGE } : { height: UPLOAD_LONG_EDGE })
            .renderAsync()
        : decoded;
    const saved = await fitted.saveAsync({ format: SaveFormat.JPEG, compress: UPLOAD_JPEG_QUALITY });
    const file = { uri: saved.uri, name: image.name.replace(/\.[^.]*$/, "") + ".jpg", type: "image/jpeg" };
    return { file, width: saved.width, height: saved.height };
  } catch (error) {
    // The App has no error reporter; a dev build at least says why the original went up.
    if (__DEV__) console.warn("compressForUpload failed; uploading the original", error);
    return { file: image };
  }
}

/** 一张图的 multipart 请求体(先压缩)。字段名 `file`(backend `MeSocialMediaView`)。 */
export async function uploadBody(image: PickedImage): Promise<FormData> {
  const body = new FormData();
  body.append("file", fileField(await compressForUpload(image)));
  return body;
}

/** 选图的结果。`unreadable`:选了却打不开的张数(数不清时记 1)。 */
export type PickResult = { images: PickedImage[]; unreadable: number };

/**
 * 打开系统图库,最多选 `room` 张。`quality` < 1 让 iOS 把 HEIC 转成 JPEG(服务器只收
 * PNG / JPEG / WebP),也让一张手机原图多半落在 5 MB 之内;`exif: false` 本地也不读 EXIF
 * —— 服务器反正会去掉。返回 null:没有相册权限。
 *
 * 打不开的图(Android 图库里已失效的媒体,logcat「Picker file open failed」):expo-image-picker 57
 * 对类型读不出的一项仍返回它,但 `type` 为 null(MediaHandler.readExtras);一张都读不出时可能
 * 什么都不返回,或整个调用抛错(FailedToReadFile 之类)。这三种都记成 `unreadable`,不再静默。
 */
export async function pickImages(room: number): Promise<PickResult | null> {
  if (room <= 0) return { images: [], unreadable: 0 };
  try {
    const res = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: true,
      selectionLimit: room,
      // iOS 15+: the order the soul tapped. Android: expo-image-picker 57 passes it to
      // the system Photo Picker (`setOrderedSelection`), which honours it only when the
      // device's picker is new enough; an older one returns media order, and there is
      // nothing further to ask it for.
      orderedSelection: true,
      quality: 0.8,
      exif: false,
      preferredAssetRepresentationMode: ImagePicker.UIImagePickerPreferredAssetRepresentationMode.Compatible,
    });
    if (res.canceled) return { images: [], unreadable: 0 };
    const assets = res.assets ?? [];
    const readable = assets.filter((a) => a.type != null);
    const images = readable.slice(0, room).map((a, i) => ({
      uri: a.uri,
      name: a.fileName ?? `image-${i + 1}.jpg`,
      type: a.mimeType ?? "image/jpeg",
    }));
    return { images, unreadable: assets.length ? assets.length - readable.length : 1 };
  } catch (error) {
    // The library asks for no permission itself (Android Photo Picker, iOS PHPicker); only this code means one was refused.
    if ((error as { code?: unknown } | null)?.code === "ERR_USER_REJECTED_PERMISSIONS") return null;
    return { images: [], unreadable: 1 };
  }
}

type Uploads = ReturnType<typeof useSoulMediaUploads<PickedImage>>;

/** 写帖子时的图片格:三列,每格一张,最后一格是「添加图片」。 */
export function ComposeMediaTray({ uploads, onAdd }: { uploads: Uploads; onAdd: () => void }) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const width = useContentWidth();
  const size = Math.floor((width - GAP * 2) / 3);
  return (
    <View testID="compose-media">
      <View style={styles.grid}>
        {uploads.items.map((it, i) => {
          const failed = it.status === "failed";
          const uploading = it.status === "uploading";
          const percent = Math.round(it.progress * 100);
          return (
            <View
              key={it.key}
              testID={`upload-${i}`}
              accessibilityLabel={tr("soul_app.circle.media.image", { i: String(i + 1) })}
              accessibilityState={{ busy: uploading }}
              style={[styles.tile, { width: size, height: size, borderColor: failed ? t.negStrong : t.hair, backgroundColor: t.s2 }]}
            >
              {/* 本机刚选的图:不进磁盘缓存(那只是把相册再抄一份),也不淡入。 */}
              <Image source={{ uri: it.source.uri }} style={[styles.fill, (uploading || failed) && styles.dim]} contentFit="cover" cachePolicy="memory" />
              {uploading ? (
                <View style={styles.overlay}>
                  <Txt testID={`upload-${i}-progress`} variant="value" tone="ink" style={styles.mono}>
                    {tr("soul_app.circle.media.uploading", { percent: String(percent) })}
                  </Txt>
                  <View style={[styles.track, { backgroundColor: t.hair }]}>
                    <View style={[styles.bar, { width: `${percent}%`, backgroundColor: t.ink }]} />
                  </View>
                </View>
              ) : null}
              {failed ? (
                <View style={[styles.overlay, { backgroundColor: t.negBg }]}>
                  <AlertTxt testID={`upload-${i}-failed`} variant="caption" tone="negInk">
                    {tr("soul_app.circle.media.failed")}
                  </AlertTxt>
                  <View testID={`upload-${i}-actions`} style={styles.actions}>
                    <Press testID={`upload-${i}-retry`} accessibilityRole="button" onPress={() => uploads.retry(it.key)} hitSlop={ACTION_HIT} style={[styles.action, { borderColor: t.hair2 }]}>
                      <Txt variant="label">{tr("soul_app.circle.media.retry")}</Txt>
                    </Press>
                    <Press testID={`upload-${i}-remove`} accessibilityRole="button" onPress={() => uploads.remove(it.key)} hitSlop={ACTION_HIT} style={[styles.action, { borderColor: t.hair2 }]}>
                      <Txt variant="label">{tr("soul_app.circle.media.remove")}</Txt>
                    </Press>
                  </View>
                </View>
              ) : (
                <Press
                  testID={`upload-${i}-remove`}
                  accessibilityRole="button"
                  accessibilityLabel={tr("soul_app.circle.media.remove")}
                  onPress={() => uploads.remove(it.key)}
                  // 22pt drawn, 44 to the finger.
                  hitSlop={11}
                  style={[styles.corner, { backgroundColor: t.s0, borderColor: t.hair2 }]}
                >
                  <Icon name="close" size={12} color={t.ink} />
                </Press>
              )}
            </View>
          );
        })}
        {uploads.room > 0 ? (
          <Press
            testID="media-add"
            accessibilityRole="button"
            accessibilityLabel={tr("soul_app.circle.media.add")}
            onPress={onAdd}
            style={[styles.tile, styles.add, { width: size, height: size, borderColor: t.hair2 }]}
          >
            <Icon name="plus" size={18} color={t.inkMuted} />
            <Txt variant="caption" tone="muted">
              {tr("soul_app.circle.media.add")}
            </Txt>
          </Press>
        ) : null}
      </View>
      <Txt testID="media-count" variant="value" tone="subtle" style={styles.count}>
        {tr("soul_app.circle.media.count", { n: String(uploads.items.length), max: String(SOUL_POST_MEDIA_MAX) })}
      </Txt>
    </View>
  );
}

/** 重试与移除只隔 4:左右各放大 2,再多后画的「移除」就盖住「重试」的右边,点重试成了移除。 */
const ACTION_HIT = { top: 11, bottom: 11, left: 2, right: 2 };

const styles = StyleSheet.create({
  grid: { flexDirection: "row", flexWrap: "wrap", gap: GAP, marginTop: 12 },
  tile: { borderWidth: 1, borderRadius: radius.none, overflow: "hidden", justifyContent: "center", alignItems: "center" },
  fill: { width: "100%", height: "100%" },
  dim: { opacity: GONE_OPACITY },
  broken: { textAlign: "center", paddingHorizontal: 8 },
  overlay: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0, justifyContent: "flex-end", padding: 8, gap: 4 },
  mono: { fontSize: typeScale.xs.fontSize },
  track: { height: 3, width: "100%" },
  bar: { height: 3 },
  actions: { flexDirection: "row", gap: 4, flexWrap: "wrap" },
  action: { borderWidth: 1, borderRadius: radius.control, paddingHorizontal: 8, paddingVertical: 4 },
  corner: { position: "absolute", top: 4, right: 4, width: 22, height: 22, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  add: { borderStyle: "dashed", borderWidth: 1, gap: 4 },
  count: { marginTop: 8, fontSize: typeScale.xs.fontSize },
  viewer: { flex: 1 },
  viewerBar: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 16, height: 48, borderBottomWidth: 1 },
});
