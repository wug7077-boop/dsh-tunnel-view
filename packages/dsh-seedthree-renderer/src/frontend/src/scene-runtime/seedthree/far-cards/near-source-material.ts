import { registerPrivateGpuTexture } from '../../rendering/resourceOwners/gpu-asset-owner'
import * as THREE from 'three'
import type { FarCardAsset } from './types'
import type { SeedthreeFarCardFadeConfig } from '../../../shared/types/seedthree-config'
import { DEFAULT_SEEDTHREE_FAR_CARD_FADE } from '../../../shared/types/seedthree-config'
import { isPackedNearSourceDescriptor } from './near-source'
import { NEAR_SOURCE_OCT_GLSL } from './near-source-data'
import { packedDirectLightShader } from './packed-direct-light'
import {
  activeTerrainSunVisStyle,
  getTerrainSunOcclusionGlobal,
  TERRAIN_SUN_VIS_STYLE_NEUTRAL,
} from './terrain-sun-occlusion'
import {
  HOST_FAR_SHADOW_PARS,
  createHostFarShadowUniforms,
  refreshHostFarShadowUniforms,
} from './host-far-shadow'
import {
  applyMountainFogShader,
  createMountainFogSunUniforms,
  getMountainFogUniforms,
  mountainFogViewportSunUniforms,
} from '../../components/mountain-fog'

const VERTEX_PARS = /* glsl */ `
uniform vec3 uNearCenter;
uniform vec3 uNearCamera;
uniform vec3 uNearViewDirection;
uniform vec3 uNearCameraRight;
uniform float uNearOrthographic;
attribute vec3 aReferenceGroundNormal;
varying vec2 vNearUv;
varying vec3 vNearCells;
varying vec3 vNearWeights;
varying mat3 vNearNormalToWorld;
varying vec3 vNearWorld;
varying vec3 vNearGroundN;
varying vec4 vNearUvAxes;
// ★ 2026-10-10 距离碎化淡出（2026-10-09 方案 §3.1）：每树所有顶点传同一个三维距离与
// 树根种子给片元（树根 = nearToWorld 原点，含树位/地形高度/父级变换）。
varying float vNearFadeDistance;
varying float vNearFadeSeed;
// ★ 2026-10-12 多模式（2026-10-12 方案 §3.2）：距离口径开关与整层统一距离值
//（0=perTree 逐树树根距离；1=unified 全层共享 uNearFadeLayerDistance，CPU 中位数）
uniform float uNearFadeMode;
uniform float uNearFadeLayerDistance;
float nearViewIndex(float row, float col) { return row*8.0+mod(col+8.0,8.0); }
// p4 天顶排是真正90度、八列仅捕获滚转不同，逐视图 UV 校正后等价。
// 不再插值方位角（相反方向的短弧仍有分支缝）；退化点只由屏幕右轴反解方位。
float nearStableAz(vec3 objView, vec3 objRight) {
  float xzLen = length(objView.xz);
  if(xzLen>1e-5)return atan(objView.x, objView.z);
  return length(objRight.xz)>1e-5?atan(-objRight.z, objRight.x):0.0;
}
`

const VERTEX_BODY = /* glsl */ `
  mat4 nearInstance=mat4(1.0);
  #ifdef USE_INSTANCING
    nearInstance=instanceMatrix;
  #endif
  mat4 nearToWorld=modelMatrix*nearInstance;
  mat3 nearLinear=mat3(nearToWorld);
  mat3 nearInv=inverse(nearLinear);
  // ★ 2026-10-10 方案 §3.1：树根世界坐标（树位矩阵原点，含父级平移/旋转/非均匀缩放与
  // 地形高度），对当前实际 draw 相机（uNearCamera）取三维距离；screen LOD/正交也消费
  // 世界距离，不受 streamer 2m 分层节流影响。树种子由树根世界位派生（每树稳定不同）。
  vec3 nearFadeRoot=(nearToWorld*vec4(0.0,0.0,0.0,1.0)).xyz;
  // ★ 2026-10-12 多模式方案 §3.2：perTree 用树根逐树距离；unified 用 CPU 层距离
  //（全层同一 keep，碎点位置仍由各树 UV×grain 分格决定）——同一 varying 出口，
  // keep 曲线/端点 discard/散列判据完全不变
  vNearFadeDistance = uNearFadeMode > 0.5
    ? uNearFadeLayerDistance
    : distance(uNearCamera, nearFadeRoot);
  vNearFadeSeed=fract(sin(dot(nearFadeRoot,vec3(12.9898,78.233,37.719)))*43758.5453);
  vec3 nearCenter=(nearToWorld*vec4(uNearCenter,1.0)).xyz;
  vec3 nearView=uNearOrthographic>.5 ? uNearViewDirection : uNearCamera-nearCenter;
  nearView=length(nearView)>1e-5 ? normalize(nearView) : vec3(0,0,1);
  vec3 nearObjectView=normalize(nearInv*nearView);
  vec3 nearObjectRight=normalize(nearInv*normalize(uNearCameraRight));
  float az=nearStableAz(nearObjectView,nearObjectRight)/6.28318530718*8.0+8.0;
  az=mod(az,8.0);
  float el=clamp(degrees(asin(clamp(nearObjectView.y,-1.0,1.0))),0.0,90.0);
  float row=el<30.0 ? 0.0 : (el<60.0 ? 1.0 : 2.0);
  float start=row*30.0;
  float span=30.0;
  // ANGLE/D3D11 在零轴附近可让独立 fract 与 floor 的结果失配：
  // 列号仍为0、小数权重却为1，整株突然采到下一列。由同一列号求余量，保持接缝连续。
  float col=floor(az);
  float u=clamp(az-col,0.0,1.0), v=clamp((el-start)/span,0.0,1.0);
  if(u+v<=1.0){
    vNearCells=vec3(nearViewIndex(row,col),nearViewIndex(row,col+1.0),nearViewIndex(row+1.0,col));
    vNearWeights=vec3(1.0-u-v,u,v);
  }else{
    vNearCells=vec3(nearViewIndex(row,col+1.0),nearViewIndex(row+1.0,col+1.0),nearViewIndex(row+1.0,col));
    vNearWeights=vec3(1.0-v,u+v-1.0,1.0-u);
  }
  // 屏幕右轴投影到每株观察平面。经过天顶时保持屏幕朝向，不与上轴叉积做相反向量混合。
  vec3 nearRight=uNearCameraRight-nearView*dot(uNearCameraRight,nearView);
  if(length(nearRight)<1e-5)nearRight=cross(abs(nearView.y)<.9?vec3(0,1,0):vec3(0,0,1),nearView);
  nearRight=normalize(nearRight);
  vec3 nearUp=normalize(cross(nearView,nearRight));
  vec3 nearObjectUvRight=normalize(nearInv*nearRight);
  vec3 nearObjectUvUp=normalize(nearInv*nearUp);
  vNearUvAxes=vec4(nearObjectUvRight.xz,nearObjectUvUp.xz);
  float scaleX=length(nearLinear[0]), scaleY=length(nearLinear[1]);
  vNearWorld=nearCenter+nearRight*position.x*scaleX+nearUp*(position.y-uNearCenter.y)*scaleY;
  transformed=(inverse(nearToWorld)*vec4(vNearWorld,1.0)).xyz;
  vNearUv=uv;
  vNearNormalToWorld=transpose(nearInv);
  // ★ 2026-10-02 外环化调色批：槽位地面法线（世界空间，fillTreeBucketSet 写入）传片元
  // 做坡向宏观调制；几何缺该属性时（未走低桶填充的形态）回退世界上轴，slope 退化为
  // 平地调制（.76+.24*max(sunY,0)），安全不 NaN。
  vNearGroundN=length(aReferenceGroundNormal)>1e-4?normalize(aReferenceGroundNormal):vec3(0,1,0);
`

const FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uNearAlbedo;
uniform sampler2D uNearNormalAo;
uniform vec2 uNearAtlasSize;
uniform sampler2D uNearSunMap;
uniform mat4 uNearSunMatrix;
uniform vec4 uNearSunParams;
// ★ S3 山影三视觉参数 uniform 化（窄带/保底/滤波半径；初值 = 中性缺省，运行时经
// registerTerrainSunVisStyle 按配置逐帧赋值——调参不重编译，不进 cacheKey）
uniform float uNearSunVisBand;
uniform float uNearSunVisFloor;
uniform float uNearSunVisFilterRadius;
uniform vec3 uNearSunDirection;
uniform vec3 uNearColorAdjust;
uniform float uNearAoStrength;
uniform float uNearTransmissionStrength;
// ★ 2026-10-02 外环化调色批（参考最外环 forestLight）：坡向宏观调制强度（1=外环口径
// .76+.24*max(dot(地面法线,太阳),0)，只调制直射项、范围 76%~100%）与冷调环境底强度
// （外环 ambient=vec3(.14,.21,.22)*ao 恒在——背光/山影区不死黑的底色；p2 场景已有
// 环境光，故默认取小值叠加）
uniform float uNearSlopeStrength;
uniform float uNearAmbientFloor;
varying vec2 vNearUv;
varying vec3 vNearCells;
varying vec3 vNearWeights;
varying mat3 vNearNormalToWorld;
varying vec3 vNearWorld;
varying vec3 vNearGroundN;
varying vec4 vNearUvAxes;
// ★ 2026-10-10 距离碎化淡出（2026-10-09 方案 §3.2/§3.3）：恒声明、缺省关闭；开关/
// 区间/颗粒只走 uniform 热更新（不进 cacheKey、不随数值 needsUpdate）。裁切注入在
// alphatest_fragment 之后、alphahash_fragment 之间执行（近源覆盖预写提前 return 之前，
// 颜色遍与预写遍都能执行——coverage-pass 镜像同一注入面）。
uniform float uNearFadeEnabled;
uniform float uNearFadeStart;
uniform float uNearFadeEnd;
uniform float uNearFadeGrain;
varying float vNearFadeDistance;
varying float vNearFadeSeed;
vec3 nearSafeNormal(vec3 n){return dot(n,n)>1e-8?normalize(n):vec3(0,1,0);}
// 捕获右轴与屏幕右轴可能有滚转差；逐视图校正 UV，避免俯视时旋转卡片却仍采旧 UV。
vec2 nearViewUv(float index){
  float az=mod(index,8.0)*0.785398163397;
  vec3 captureRight=vec3(cos(az),0.0,-sin(az));
  vec2 axis=vec2(dot(captureRight.xz,vNearUvAxes.xy),dot(captureRight.xz,vNearUvAxes.zw));
  axis=length(axis)>1e-5?normalize(axis):vec2(1,0);
  vec2 p=vNearUv-.5;
  return vec2(dot(p,axis),dot(p,vec2(-axis.y,axis.x)))+.5;
}
vec2 nearAtlasUv(float index){
  vec2 cell=vec2(mod(index,8.0),floor(index/8.0));
  vec2 pad=vec2(0.5)/uNearAtlasSize*vec2(8.0,4.0);
  return (cell+clamp(nearViewUv(index),pad,vec2(1.0)-pad))/vec2(8.0,4.0);
}
// ★ B1（审查 backlit-dark-tree）：单点比较走**窄带**（bias 0.0025/带 uNearSunVisBand
// 缺省 0.004——Δ=stored-z≥0 时 (Δ+0.0025)/0.004+0.5≥1 ⇒ 未遮挡点完整可见，不再被
// 深度域宽带压到 ~0.55）；软影为 shadow-map **UV 空间对单点比较结果取 max**（中心
// 1 次 + 邻域）：未遮挡点完整可见，且陡坡深度图上邻 texel 陡壁不产生伪遮挡（B4 实测
// 「平均」会把沟谷未遮挡树拉暗）。已知取舍（S3 登记）：任一邻样本亮即可消除中心阴影
// ——窄于 ~2 texel 的影带会被收缩/漏光，实景保真待 GL 夹具复验（FC-04）。
// 保底 uNearSunVisFloor（缺省 0.55）为艺术参数（山影最暗保留 55% 直射当量）。
// ★ S3 uniform 化：邻域循环用**固定 ±2 常量边界 + 半径门控 continue**（WebGL1 安全，
// uniform 调整零重编译；radius 1→仅中心、3→±1、5→±2，配置层只认 1/3/5）。
${HOST_FAR_SHADOW_PARS}
float nearSunVisSample(vec2 uv,float z){
  float depth=unpackRGBAToDepth(texture2D(uNearSunMap,uv));
  return clamp((depth+uNearSunParams.y-z)/uNearSunVisBand+.5,0.0,1.0);
}
float nearLegacyTerrainVisibility(){
  if(uNearSunParams.x<.5)return 1.0;
  vec4 p=uNearSunMatrix*vec4(vNearWorld,1.0);
  vec3 q=p.xyz/p.w;
  if(any(lessThan(q,vec3(0)))||any(greaterThan(q,vec3(1))))return 1.0;
  // ★ B4 实测修订：平均在陡坡深度图上有伪影——沟谷未遮挡树被 3.5m 外陡壁 texel 拉进
  // 遮挡（下半陡坡带整体 ×0.5 实测）。改 max（任一邻域未遮挡即未遮挡）：未遮挡点完整
  // 可见（中心点=1 时恒 1），影边软化为收缩式（~1 texel），不引入伪遮挡。
  vec2 texel=vec2(1.0)/vec2(textureSize(uNearSunMap,0));
  float vis=nearSunVisSample(q.xy,q.z);
  for(int dy=-2;dy<=2;dy++)
  for(int dx=-2;dx<=2;dx++){
    if(abs(float(dx))>uNearSunVisFilterRadius*0.5||abs(float(dy))>uNearSunVisFilterRadius*0.5)continue;
    if(dx==0&&dy==0)continue;
    vis=max(vis,nearSunVisSample(q.xy+vec2(float(dx),float(dy))*texel,q.z));
  }
  return max(uNearSunVisFloor,vis);
}
float nearTerrainVisibility(){
  if(uHostFarShadowParams.x>.5)return hostFarShadowVisibility(vNearWorld,uNearSunVisFloor);
  return nearLegacyTerrainVisibility();
}
`

const MAP_BODY = /* glsl */ `
  vec4 nearPremul=vec4(0);
  float nearAoSum=0.0;
  vec3 nearLightNormals[3];
  vec3 nearLightWeights=vec3(0);
  for(int i=0;i<3;i++){
    // 视图编号为离散值；透视插值的浮点误差不能参与图集行列的 floor/mod。
    float nearCell=floor(vNearCells[i]+.5);
    vec2 coord=nearAtlasUv(nearCell);
    vec4 alb=texture2D(uNearAlbedo,coord);
    vec4 nao=texture2D(uNearNormalAo,coord);
    vec2 viewUv=nearViewUv(nearCell);
    float inside=all(greaterThanEqual(viewUv,vec2(0)))&&all(lessThanEqual(viewUv,vec2(1)))?1.0:0.0;
    float w=vNearWeights[i]*alb.a*inside;
    nearPremul.rgb+=alb.rgb*w;
    nearPremul.a+=w;
    nearAoSum+=nao.a*w;
    nearLightNormals[i]=nearSafeNormal(mat3(viewMatrix)*vNearNormalToWorld*(nao.rgb*2.0-1.0));
    nearLightWeights[i]=w;
  }
  float nearCoverage=max(nearPremul.a,1e-5);
  nearLightWeights/=nearCoverage;
  vec3 nearHemiNormal=nearLightNormals[0]*nearLightWeights.x+nearLightNormals[1]*nearLightWeights.y+nearLightNormals[2]*nearLightWeights.z;
  diffuseColor.rgb*=nearPremul.rgb/nearCoverage;
  diffuseColor.rgb*=uNearColorAdjust;
  diffuseColor.a*=nearPremul.a;
  // ★ B2（审查 backlit-dark-tree）：烘焙 AO 先钳到 [0.38,1]（冠层同款可读性下限——
  // 八方向全遮挡时 raw=0 会把场景间接光与环境底一起压灭，背光冠失去可读底色）；
  // uNearAoStrength 仍向 1 混合（旋钮校准能力保留，强度<1 时下限相应放宽）
  float nearAo=mix(1.0,clamp(nearAoSum/nearCoverage,0.38,1.0),uNearAoStrength);
`

const PACKED_DATA_PARS = /* glsl */ `
${NEAR_SOURCE_OCT_GLSL}
uniform float uNearMaxDataMip;
uniform vec3 uNearTransmissionColor;
// 保留滤波足迹内的法线和权重，方向光在各采样上求值后再过滤。
// 把相反法线先平均再归一化，会把缓慢的 UV/mip 变化放大成整株明暗尖峰。
struct NearData {
  vec3 normal;float ao;float transmission;
  vec3 normals[8];vec4 weights0;vec4 weights1;
  vec4 transmission0;vec4 transmission1;
  vec4 concentration0;vec4 concentration1;
};
float nearPackedLod(){
  vec2 unit=uNearAtlasSize/vec2(8.0,4.0);
  float footprint=max(length(dFdx(vNearUv)*unit),length(dFdy(vNearUv)*unit));
  return clamp(log2(max(footprint,1e-6)),0.0,uNearMaxDataMip);
}
vec2 nearPackedAtlasUv(float index,float lod){
  vec2 cell=vec2(mod(index,8.0),floor(index/8.0));
  vec2 pad=vec2(.5*exp2(lod))/uNearAtlasSize*vec2(8.0,4.0);
  return (cell+clamp(nearViewUv(index),pad,vec2(1.0)-pad))/vec2(8.0,4.0);
}
vec4 nearPackedAlbedo(float index,float lod){
  float level=floor(lod),next=min(level+1.0,uNearMaxDataMip);
  vec4 a=textureLod(uNearAlbedo,nearPackedAtlasUv(index,level),level);
  vec4 b=textureLod(uNearAlbedo,nearPackedAtlasUv(index,next),next);
  return mix(a,b,fract(lod));
}
NearData nearPackedBilinear(vec2 coord,float index,int level){
  ivec2 size=textureSize(uNearNormalAo,level);
  ivec2 unit=size/ivec2(8,4);
  ivec2 first=ivec2(mod(index,8.0),floor(index/8.0))*unit;
  ivec2 last=first+unit-ivec2(1);
  vec2 pixel=coord*vec2(size)-.5;
  ivec2 base=ivec2(floor(pixel));vec2 f=fract(pixel);
  vec4 a=texelFetch(uNearNormalAo,clamp(base,first,last),level);
  vec4 b=texelFetch(uNearNormalAo,clamp(base+ivec2(1,0),first,last),level);
  vec4 c=texelFetch(uNearNormalAo,clamp(base+ivec2(0,1),first,last),level);
  vec4 d=texelFetch(uNearNormalAo,clamp(base+ivec2(1,1),first,last),level);
  NearData result;
  result.normals[0]=nearSafeNormal(mat3(viewMatrix)*vNearNormalToWorld*nearDecodeOct(a.rg));
  result.normals[1]=nearSafeNormal(mat3(viewMatrix)*vNearNormalToWorld*nearDecodeOct(b.rg));
  result.normals[2]=nearSafeNormal(mat3(viewMatrix)*vNearNormalToWorld*nearDecodeOct(c.rg));
  result.normals[3]=nearSafeNormal(mat3(viewMatrix)*vNearNormalToWorld*nearDecodeOct(d.rg));
  result.normals[4]=vec3(0,1,0);result.normals[5]=vec3(0,1,0);
  result.normals[6]=vec3(0,1,0);result.normals[7]=vec3(0,1,0);
  result.weights0=vec4((1.0-f.x)*(1.0-f.y),f.x*(1.0-f.y),(1.0-f.x)*f.y,f.x*f.y);
  result.weights1=vec4(0);
  result.transmission0=vec4(a.a,b.a,c.a,d.a);result.transmission1=vec4(0);
  vec4 packedB=floor(vec4(a.b,b.b,c.b,d.b)*255.0+.5);
  vec4 ao=floor(packedB/16.0)/15.0;
  result.concentration0=mod(packedB,16.0)/15.0;result.concentration1=vec4(1);
  vec2 channels=vec2(dot(ao,result.weights0),dot(result.transmission0,result.weights0));
  // 半球光线性过滤；不重新归一化这个加权向量。
  result.normal=result.normals[0]*result.weights0.x*result.concentration0.x+result.normals[1]*result.weights0.y*result.concentration0.y+result.normals[2]*result.weights0.z*result.concentration0.z+result.normals[3]*result.weights0.w*result.concentration0.w;
  result.ao=channels.x;result.transmission=channels.y;return result;
}
NearData nearPackedSample(float index,float lod){
  int level=int(floor(lod));float f=fract(lod);
  int next=min(level+1,int(uNearMaxDataMip));
  NearData a=nearPackedBilinear(nearPackedAtlasUv(index,float(level)),index,level);
  if(next==level)return a;
  NearData b=nearPackedBilinear(nearPackedAtlasUv(index,float(next)),index,next);
  NearData result=a;
  result.weights0=a.weights0*(1.0-f);result.weights1=b.weights0*f;
  result.normals[4]=b.normals[0];result.normals[5]=b.normals[1];
  result.normals[6]=b.normals[2];result.normals[7]=b.normals[3];
  result.transmission1=b.transmission0;result.concentration1=b.concentration0;
  result.normal=mix(a.normal,b.normal,f);
  result.ao=mix(a.ao,b.ao,f);result.transmission=mix(a.transmission,b.transmission,f);return result;
}
float nearDataWeight(NearData data,int index){return index<4?data.weights0[index]:data.weights1[index-4];}
float nearDataTransmission(NearData data,int index){return index<4?data.transmission0[index]:data.transmission1[index-4];}
float nearDataConcentration(NearData data,int index){return index<4?data.concentration0[index]:data.concentration1[index-4];}
// 用平均法线长度估计滤波足迹内朝向分散程度。单位法线严格保留原配方；
// 完全分散的足迹退到球面对余弦受光的平均值 1/4，避免微小方向残差变成黑面。
// 中间集中度是连续的矩近似，并非完整叶面方向分布积分。
float nearFilteredNdotL(float cosine,float concentration){
  float mu=cosine*concentration;
  return .5*(mu+sqrt(mu*mu+.25*(1.0-concentration*concentration)));
}
float nearFilteredBackSquare(float cosine,float concentration){
  float mu=cosine*concentration;
  float second=mu*mu+(1.0-concentration*concentration)/3.0;
  return max(0.0,.5*(second-mu*sqrt(second)));
}
`

const PACKED_MAP_BODY = /* glsl */ `
  vec4 nearPremul=vec4(0);
  float nearAoSum=0.0,lod=nearPackedLod();
  NearData nearViewData[3];
  vec3 nearHemiNormal=vec3(0);
  vec3 nearLightWeights=vec3(0);
  for(int i=0;i<3;i++){
    // ANGLE/D3D11 插值后可得到 7.999999 等编号，先恢复整数再统一采样三个通道。
    float nearCell=floor(vNearCells[i]+.5);
    vec4 alb=nearPackedAlbedo(nearCell,lod);
    NearData data=nearPackedSample(nearCell,lod);
    nearViewData[i]=data;
    vec2 viewUv=nearViewUv(nearCell);
    float inside=all(greaterThanEqual(viewUv,vec2(0)))&&all(lessThanEqual(viewUv,vec2(1)))?1.0:0.0;
    float w=vNearWeights[i]*alb.a*inside;
    nearPremul.rgb+=alb.rgb*w;nearPremul.a+=w;
    nearAoSum+=data.ao*w;
    nearHemiNormal+=data.normal*w;
    nearLightWeights[i]=w;
  }
  float nearCoverage=max(nearPremul.a,1e-5);
  nearLightWeights/=nearCoverage;
  nearHemiNormal/=nearCoverage;
  diffuseColor.rgb*=nearPremul.rgb/nearCoverage;
  diffuseColor.rgb*=uNearColorAdjust;
  diffuseColor.a*=nearPremul.a;
  // ★ B2（审查 backlit-dark-tree）：烘焙 AO 先钳到 [0.38,1]（冠层同款可读性下限——
  // 八方向全遮挡时 raw=0 会把场景间接光与环境底一起压灭，背光冠失去可读底色）；
  // uNearAoStrength 仍向 1 混合（旋钮校准能力保留，强度<1 时下限相应放宽）
  float nearAo=mix(1.0,clamp(nearAoSum/nearCoverage,0.38,1.0),uNearAoStrength);
`

// 覆盖率仍按原来的三视图/两级 mip 求值。导数在裁切前统一计算，
// 法线数据留到 alpha/淡出通过后；预写遍在同一接缝直接返回，只消费覆盖率。
const CULLED_PACKED_MAP_BODY = /* glsl */ `
  vec4 nearPremul=vec4(0);
  float nearAoSum=0.0,lod=nearPackedLod();
  NearData nearViewData[3];
  vec3 nearHemiNormal=vec3(0);
  vec3 nearLightWeights=vec3(0);
  vec3 nearCells=vec3(0);
  for(int i=0;i<3;i++){
    float nearCell=floor(vNearCells[i]+.5);
    nearCells[i]=nearCell;
    vec4 alb=nearPackedAlbedo(nearCell,lod);
    vec2 viewUv=nearViewUv(nearCell);
    float inside=all(greaterThanEqual(viewUv,vec2(0)))&&all(lessThanEqual(viewUv,vec2(1)))?1.0:0.0;
    float w=vNearWeights[i]*alb.a*inside;
    nearPremul.rgb+=alb.rgb*w;nearPremul.a+=w;
    nearLightWeights[i]=w;
  }
  float nearCoverage=max(nearPremul.a,1e-5);
  diffuseColor.rgb*=nearPremul.rgb/nearCoverage;
  diffuseColor.rgb*=uNearColorAdjust;
  diffuseColor.a*=nearPremul.a;
`

const CULLED_PACKED_DATA_BODY = /* glsl */ `
  for(int i=0;i<3;i++){
    float w=nearLightWeights[i];
    if(w<=0.0)continue;
    float nearCell=nearCells[i];
    NearData data=nearPackedSample(nearCell,lod);
    nearViewData[i]=data;
    nearAoSum+=data.ao*w;
    nearHemiNormal+=data.normal*w;
  }
  nearLightWeights/=nearCoverage;
  nearHemiNormal/=nearCoverage;
  float nearAo=mix(1.0,clamp(nearAoSum/nearCoverage,0.38,1.0),uNearAoStrength);
`

/**
 * 距离碎化淡出裁切（方案 §3.2 冻结算法）：
 * - `d≥e` 显式 discard（不依赖随机数端点巧合）；`d≤s` keep=1 直接跳过散列；
 * - 中间区间保留比例 `keep = 1 − smoothstep(s,e,d)`（与冻结式 `1 − t²(3−2t)` 等价）；
 * - 稳定散列碎化：`cell = floor(vNearUv × grain)` 采**卡片几何 UV**（观察方向选图不
 *   重抽碎点；禁 instanceID/池行号/帧号/时间/屏幕坐标），树种子 vNearFadeSeed 来自
 *   树根世界坐标（同树同掩码、拉远裁切集单调扩大、拉回按同一掩码恢复）；
 *   终审修复：散列输入必须是离散分格 cell（floor 先行）——同一 grain
 *   分格内像素共享同一 h（分格碎块溶解）；此前直吃连续乘积 vNearUv×grain 退化为
 *   逐像素噪声，与冻结式及面板「颗粒越大碎点越细」语义不符。
 * - 像素裁切语义：不乘 opacity、不改 transparent/depthWrite；保留片元继续走既有
 *   PBR/调色/透光/山影与雾。
 * 注入位置：`#include <alphatest_fragment>`（三视图混合 alpha/轮廓裁切）之后、
 * `#include <alphahash_fragment>` 之前——位于近源覆盖预写「提前 return」之前，
 * 颜色遍与预写遍执行同一裁切（TC-05）。
 */
const NEAR_FADE_CUT = /* glsl */ `
if(uNearFadeEnabled>0.5){
  if(vNearFadeDistance>=uNearFadeEnd)discard;
  float nearFadeKeep=1.0-smoothstep(uNearFadeStart,uNearFadeEnd,vNearFadeDistance);
  if(nearFadeKeep<1.0){
    // §3.2 冻结式：cell=floor(vNearUv×grain)、以 cell 计算散列（同 cell 恒定同 h）
    float nearFadeH=fract(sin(dot(floor(vNearUv*uNearFadeGrain)+vNearFadeSeed*17.0,vec2(12.9898,78.233)))*43758.5453);
    if(nearFadeH>=nearFadeKeep)discard;
  }
}
`

/** 增强档由标准材质处理场景灯、曝光与输出；捕获法线不再叠一遍球体法线。 */

/**
 * 增强档调色（用户要求「可增加颜色调节」）：实例级注册表，
 * `registerNearSourceColorAdjust` 由 renderer 按预设配置挂载/卸载（返回注销函数），
 * `onBeforeRender` 逐 draw 读解析后的活动值落到材质——保存即生效，不重烘不换资产。
 * 多实例（同 Canvas 多 mesh 绑定 / 分屏 pane）并存时**最后注册者生效**；全部注销才
 * 复位中性（避免任一实例卸载把存活实例的调色静默清零）。null/缺省 = 全中性
 * （唯 transmission 按 观感修订默认 0.45，基线硬编码为 0.16）。
 */
type NearSourceColorAdjust = {
  brightness: number
  tint: readonly [number, number, number]
  aoStrength: number
  transmission: number
}
const NEAR_SOURCE_ADJUST_NEUTRAL: NearSourceColorAdjust = {
  brightness: 1,
  tint: [1, 1, 1],
  aoStrength: 1,
  transmission: 0.45,
}
/**
 * R3 + S2 修订（审查 front-sun-black / backlit-fix-followup）：
 * 调色注册按 **renderer 弱键控 + owner 列表**——每视口 Canvas 的 gl 独立一份注册
 * 列表，每个 ManagedSeedthree 实例一项（同预设多 Mesh 各持独立 owner）；draw 读
 * 「最后存活的注册」。S2 反例修复：原单值 + 值匹配删除会把「同值后注册者注销」
 * 误清仍在使用的配置（同预设双 Mesh 受影响）；列表式注销只移除自身。legacy/low
 * 由 renderer 侧过滤不注册。WeakMap：renderer 销毁自动回收。
 * 残余限界（如实登记）：同一 renderer 上多个 balanced 预设并存且调色不同——最后
 * 存活注册者胜（真需求出现再深化到 per-material 归属）。
 */
type NearSourceAdjustOwner = { adjust: NearSourceColorAdjust }
const nearSourceAdjustByRenderer = new WeakMap<THREE.WebGLRenderer, Array<NearSourceAdjustOwner>>()
const activeNearSourceAdjust = (renderer: THREE.WebGLRenderer): NearSourceColorAdjust => {
  const list = nearSourceAdjustByRenderer.get(renderer)
  return list && list.length > 0 ? list[list.length - 1]!.adjust : NEAR_SOURCE_ADJUST_NEUTRAL
}

function normalizeNearSourceAdjust(
  adjust: Partial<{
    brightness: number
    tint: readonly [number, number, number]
    aoStrength: number
    transmission: number
  }> | null,
): NearSourceColorAdjust {
  const source = adjust ?? {}
  return {
    brightness: Number.isFinite(source.brightness) ? source.brightness! : 1,
    tint: [
      Number.isFinite(source.tint?.[0]) ? source.tint![0]! : 1,
      Number.isFinite(source.tint?.[1]) ? source.tint![1]! : 1,
      Number.isFinite(source.tint?.[2]) ? source.tint![2]! : 1,
    ],
    aoStrength: Number.isFinite(source.aoStrength) ? source.aoStrength! : 1,
    transmission: Number.isFinite(source.transmission) ? source.transmission! : 0.45,
  }
}

export function registerNearSourceColorAdjust(
  renderer: THREE.WebGLRenderer,
  adjust: Partial<{
    brightness: number
    tint: readonly [number, number, number]
    aoStrength: number
    transmission: number
  }> | null,
): () => void {
  const owner: NearSourceAdjustOwner = { adjust: normalizeNearSourceAdjust(adjust) }
  const list = nearSourceAdjustByRenderer.get(renderer) ?? []
  list.push(owner)
  nearSourceAdjustByRenderer.set(renderer, list)
  return () => {
    // S2：注销只移除自身 owner——最后存活注册者继续生效（不整条删除）
    const cur = nearSourceAdjustByRenderer.get(renderer)
    if (!cur) return
    const i = cur.indexOf(owner)
    if (i >= 0) cur.splice(i, 1)
  }
}

/**
 * 均衡远环树卡距离碎化淡出（方案 §3.3 材质接口）：把淡出配置写入近源
 * 材质私有 uniform——只写 `userData.nearSourceUniforms` 的**既有 value 对象**（不替换
 * 对象身份；onBeforeCompile 已把这些对象共享进 shader.uniforms，写值即两遍同帧生效）。
 * - 非近源材质（`userData.nearSource !== true`）直接跳过：兼容/节能卡与外环卡各有
 *   自己的淡出面，不得串写；无 `nearSourceUniforms` 的畸形近源材质同样跳过；
 * - `fade = null` = 关闭淡出（enabled=0），已保存的区间/颗粒数值保留（草稿语义）；
 * - 异常配置由共享归一化（normalizeSeedthreeFarCardFadeConfig）先防御，此处不再校验；
 * - 无全 renderer 注册表：按材质逐个写，不继承调色「最后注册者胜」的限界。
 * RED 骨架：本函数只写值，片元淡出裁切尚未注入（enabled=1 暂无视觉效果）；
 * GREEN 落地 shader 注入与固定 cacheKey 版本（数值/开关变化不重编译、不进 descriptor）。
 */
export function updateNearSourceMaterialFade(
  material: THREE.Material,
  fade: SeedthreeFarCardFadeConfig | null,
): void {
  if (material.userData.nearSource !== true) return
  const uniforms = material.userData.nearSourceUniforms as
    | {
        uNearFadeEnabled: { value: number }
        uNearFadeStart: { value: number }
        uNearFadeEnd: { value: number }
        uNearFadeGrain: { value: number }
        uNearFadeMode: { value: number }
        uNearFadeLayerDistance: { value: number }
      }
    | undefined
  if (!uniforms) return
  uniforms.uNearFadeEnabled.value = fade?.enabled === true ? 1 : 0
  // 多模式方案 §3.2：距离口径随配置写入（autoDistance 不进材质——
  // 窗口已在 renderer 消费端解析为具体 start/end 数值）
  uniforms.uNearFadeMode.value = fade?.mode === 'unified' ? 1 : 0
  if (fade) {
    uniforms.uNearFadeStart.value = fade.distance.start
    uniforms.uNearFadeEnd.value = fade.distance.end
    uniforms.uNearFadeGrain.value = fade.grain
  }
}

/**
 * 多模式方案 §3.1/§3.2：写入整层统一距离（streamer 按池归属树根到相机
 * 距离的中位数计算，移动帧更新）。与 updateNearSourceMaterialFade 同守卫（非近源材质
 * 直接跳过）；纯写值，仅 unified 模式（uNearFadeMode=1）在 shader 中消费。
 */
export function updateNearSourceMaterialLayerDistance(
  material: THREE.Material,
  layerDistance: number,
): void {
  if (material.userData.nearSource !== true) return
  const uniforms = material.userData.nearSourceUniforms as
    { uNearFadeLayerDistance?: { value: number } } | undefined
  if (!uniforms?.uNearFadeLayerDistance) return
  uniforms.uNearFadeLayerDistance.value = layerDistance
}

export function createNearSourceMaterial(asset: FarCardAsset): THREE.MeshStandardMaterial {
  const packed = isPackedNearSourceDescriptor(asset.descriptor)
  const center = asset.bounds.getCenter(new THREE.Vector3())
  const image = asset.textures[0]!.image as { width: number; height: number }
  const fallback = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  fallback.needsUpdate = true
  const uniforms = {
    uNearCenter: { value: center },
    uNearCamera: { value: new THREE.Vector3() },
    uNearViewDirection: { value: new THREE.Vector3(0, 0, 1) },
    uNearCameraRight: { value: new THREE.Vector3(1, 0, 0) },
    uNearOrthographic: { value: 0 },
    uNearAlbedo: { value: asset.textures[0] },
    uNearNormalAo: { value: asset.textures[1] },
    uNearAtlasSize: { value: new THREE.Vector2(image.width, image.height) },
    uNearSunMap: { value: fallback as THREE.Texture },
    uNearSunMatrix: { value: new THREE.Matrix4() },
    uNearSunParams: { value: new THREE.Vector4() },
    // S3：山影三视觉参数初值 = 中性缺省（与改前编译常量同值，视觉零变化）
    uNearSunVisFloor: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.floor },
    uNearSunVisBand: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.softness },
    uNearSunVisFilterRadius: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.filterRadius },
    uNearSunDirection: { value: new THREE.Vector3(0, 1, 0) },
    uNearColorAdjust: { value: new THREE.Vector3(1, 1, 1) },
    uNearAoStrength: { value: 1 },
    // 外环化调色批：坡向宏观调制（1=外环 forestLight 口径）与冷调环境底
    // （默认 0.5——场景环境光之外的冷调底；0 即不叠加该项）
    uNearSlopeStrength: { value: 1 },
    // B4 实测：p2 近源卡仅占画面树像素 ~1-2%，背光观感主体由近环真树与兼容卡承载
    // （四连参数实验无效+关影实验+调色标记定位）；本值对 p2 有效的可读性底，取中庸 0.5
    uNearAmbientFloor: { value: 0.5 },
    // 近环基准 0.16 偏暗（用户实测背光全黑无透亮）；默认 0.45，面板可调
    uNearTransmissionStrength: { value: 0.45 },
    uNearMaxDataMip: { value: Math.max(0, asset.textures[1]!.mipmaps.length - 1) },
    // 均衡远环树卡距离碎化淡出：恒声明四 uniform、缺省关闭
    //（零视觉变化）。RED 骨架口径：只有私有 uniform 面 + updateNearSourceMaterialFade
    // 写值；片元淡出裁切的 shader 注入与 customProgramCacheKey 固定版本提升在 GREEN
    // 落地（见 -seedthree-balanced-far-card-distance-fade-implementation.md §3.2）。
    uNearFadeEnabled: { value: 0 },
    uNearFadeStart: { value: DEFAULT_SEEDTHREE_FAR_CARD_FADE.distance.start },
    uNearFadeEnd: { value: DEFAULT_SEEDTHREE_FAR_CARD_FADE.distance.end },
    uNearFadeGrain: { value: DEFAULT_SEEDTHREE_FAR_CARD_FADE.grain },
    // 多模式方案 §3.2：距离口径（0=perTree 逐树树根距离；1=unified 整层
    // 统一）与层距离值（CPU 中位数，streamer 写入；仅 mode=1 时消费）
    uNearFadeMode: { value: 0 },
    uNearFadeLayerDistance: { value: 0 },
    uNearTransmissionColor: {
      // 捕获缺透光色（[0,0,0]）时兜底暖绿——否则背光树全黑（透光贡献为零）
      value: new THREE.Color().fromArray(
        (asset.leafTransmissionColor ?? [0, 0, 0]).every(v => v <= 1e-6)
          ? [0.45, 0.62, 0.3]
          : asset.leafTransmissionColor!,
      ),
    },
    ...createHostFarShadowUniforms(),
  }
  const fogSun = createMountainFogSunUniforms()
  const material = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    map: asset.textures[0],
    roughness: 0.9,
    metalness: 0,
    alphaTest: asset.descriptor.alphaCutoff,
    alphaToCoverage: true,
    side: THREE.DoubleSide,
    depthWrite: true,
    transparent: false,
    fog: true,
  })
  // 距离碎化淡出注入进入 shader 形态 → 固定版本 v7→v8（方案 §3.3：
  // 只提升固定版本；开关/距离/颗粒/相机不进 cacheKey，不随数值变化 needsUpdate）
  // 多模式距离口径分支（uNearFadeMode/uNearFadeLayerDistance）→ v8→v9
  // 仅 packed 数据裁剪；legacy 的隐式纹理导数与近景真树材质保持原路径。
  // false 用于同产物完整计算对照；切换后调用方须置 needsUpdate。
  material.userData.nearSourceCullUnused = true
  const cullsUnused = () => packed && material.userData.nearSourceCullUnused !== false
  // 固定采样下标不减少受光项；false 仅用于同产物对照，调用方切换后置 needsUpdate。
  material.userData.nearSourceStaticLight = true
  const usesStaticLight = () => packed && material.userData.nearSourceStaticLight !== false
  material.customProgramCacheKey = () =>
    `s3far-near-standard-v11-fixed-direct-v2|${asset.descriptor.channelLayoutVersion}|${cullsUnused() ? 'culled' : 'full'}|${usesStaticLight() ? 'static' : 'dynamic'}`
  material.userData.nearSource = true
  material.userData.nearSourceUniforms = uniforms
  material.userData.balancedViewMix = { indices: [0, 0, 0], weights: [1, 0, 0] }
  material.userData.mountainFogHandled = true
  material.userData.formalShadowHandled = true
  material.onBeforeRender = (renderer, _scene, camera) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    uniforms.uNearCamera.value.setFromMatrixPosition(camera.matrixWorld)
    uniforms.uNearViewDirection.value.setFromMatrixColumn(camera.matrixWorld, 2).normalize()
    uniforms.uNearCameraRight.value.setFromMatrixColumn(camera.matrixWorld, 0).normalize()
    uniforms.uNearOrthographic.value = (camera as THREE.OrthographicCamera).isOrthographicCamera
      ? 1
      : 0
    // 调色热应用（模块态 → 材质；保存即生效不重烘）
    const adj = activeNearSourceAdjust(renderer)
    uniforms.uNearColorAdjust.value.set(
      adj.brightness * adj.tint[0],
      adj.brightness * adj.tint[1],
      adj.brightness * adj.tint[2],
    )
    uniforms.uNearAoStrength.value = adj.aoStrength
    uniforms.uNearTransmissionStrength.value = adj.transmission
    // S3 山影三视觉参数热应用（注册表 → 材质 uniform；与调色同位同式，不读 enabled
    // ——开关语义归 TerrainSunOcclusionDriver 停烘焙清纹理）
    const visStyle = activeTerrainSunVisStyle(renderer)
    uniforms.uNearSunVisFloor.value = visStyle.floor
    uniforms.uNearSunVisBand.value = visStyle.softness
    uniforms.uNearSunVisFilterRadius.value = visStyle.filterRadius
    const snap = getTerrainSunOcclusionGlobal(renderer)
    if (snap?.ready && snap.texture && snap.matrix) {
      uniforms.uNearSunMap.value = snap.texture
      uniforms.uNearSunMatrix.value.copy(snap.matrix)
      uniforms.uNearSunParams.value.set(1, snap.bias, snap.version, 1)
      const e = snap.matrix.elements
      uniforms.uNearSunDirection.value.set(-e[2]!, -e[6]!, -e[10]!).normalize()
    } else uniforms.uNearSunParams.value.x = 0
    // F3（评审）：山地雾 uniform 组按 gl 键控——必须传**本格 renderer**；无参调用落入
    // 中性组（恒 uMFEnabled=0），近源树卡缺失太阳方向/染色（mountain-fog.ts 键控语义）。
    if (getMountainFogUniforms(renderer).uMFEnabled.value > 0.5) {
      const slot = mountainFogViewportSunUniforms(renderer)
      fogSun.uMFSunDir.value.copy(slot.uMFSunDir.value)
      fogSun.uMFSunColor.value.copy(slot.uMFSunColor.value)
      fogSun.uMFSunTintGate.value = slot.uMFSunTintGate.value
    }
  }
  material.onBeforeCompile = (shader, renderer) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    const cullUnused = cullsUnused()
    Object.assign(shader.uniforms, uniforms)
    const anchors = [
      '#include <map_fragment>',
      '#include <normal_fragment_maps>',
      '#include <lights_fragment_begin>',
    ]
    if (anchors.some(a => !shader.fragmentShader.includes(a)))
      throw new Error('近环同源树卡标准材质锚点缺失')
    // 方案 §3.3：淡出裁切注入锚点缺失必须显式抛错（不静默跳过）
    const fadeAnchor = '#include <alphahash_fragment>'
    if (!shader.fragmentShader.includes(fadeAnchor))
      throw new Error('近环同源树卡淡出裁切片元锚点缺失')
    // 收口（§3.3 顶点/片元一致）：顶点注入锚点缺失同样显式抛错——
    // VERTEX_PARS/VERTEX_BODY 的 replace 静默无操作会以 GLSL link 错误晚爆，先诊断
    const vertexAnchors = ['#include <common>', '#include <begin_vertex>']
    if (vertexAnchors.some(a => !shader.vertexShader.includes(a)))
      throw new Error('近环同源树卡淡出裁切顶点锚点缺失')
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERTEX_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERTEX_BODY}`)
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        // r184 meshphysical 片元不含 <packing>（shadow 链不再引入），而注入的
        // nearTerrainVisibility 调用 unpackRGBAToDepth —— 前置 include 先定义后使用
        //（与 far-cards/material.ts 兼容卡注入同式；模板已含 packing 时会重复定义，
        // 由上方模板断言用例锁定该前提）。
        `#include <common>\n#include <packing>\n${FRAGMENT_PARS}\n${packed ? PACKED_DATA_PARS : ''}`,
      )
      .replace(
        '#include <map_fragment>',
        packed ? (cullUnused ? CULLED_PACKED_MAP_BODY : PACKED_MAP_BODY) : MAP_BODY,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>\nnormal=nearSafeNormal(nearHemiNormal);`,
      )
      // ★ 2026-10-10 方案 §3.2：淡出裁切注入在 alphatest_fragment（既有三视图混合
      // alpha/轮廓裁切）之后、alphahash_fragment 之前——近源覆盖预写提前 return 之前，
      // 颜色遍与预写遍（coverage-pass 镜像同一 onBeforeCompile）执行同一裁切。
      .replace(
        fadeAnchor,
        `${NEAR_FADE_CUT}\n${fadeAnchor}${cullUnused ? `\n${CULLED_PACKED_DATA_BODY}` : ''}`,
      )
      .replace(
        '#include <aomap_fragment>',
        `#include <aomap_fragment>
reflectedLight.indirectDiffuse*=nearAo;
// ★ 2026-10-02 外环化调色批：冷调环境底（外环 forestLight 的 ambient=vec3(.14,.21,.22)*ao
// 恒在——背光/山影区不死黑）。场景环境光之外的小幅叠加，强度 uNearAmbientFloor 可调。
reflectedLight.indirectDiffuse+=vec3(.14,.21,.22)*diffuseColor.rgb*nearAo*uNearAmbientFloor;`,
      )
    // 同一方向光使用共享山体可见度时跳过其原生影图，避免两次压暗。
    let lights = THREE.ShaderChunk.lights_fragment_begin
    const begin = lights.indexOf('#if ( NUM_DIR_LIGHTS > 0 )')
    const end = lights.indexOf('\n#endif', begin)
    if (begin < 0 || end < 0) throw new Error('近环同源树卡方向光锚点缺失')
    const block = lights
      .slice(begin, end)
      // three 会展开方向光循环；临时变量须在循环外声明，避免多灯时重复定义。
      .replace(
        'DirectionalLight directionalLight;',
        'DirectionalLight directionalLight;\nIncidentLight nearViewLight;\nbool nearHostMatch;\nbool nearLegacyMatch;\nbool nearTerrainApplies;\nfloat nearTerrainVis;\nfloat nearSlopeMod;',
      )
      .replace(
        'getDirectionalLightInfo( directionalLight, directLight );',
        `getDirectionalLightInfo( directionalLight, directLight );
        nearHostMatch=uHostFarShadowParams.x>.5 && dot(directLight.direction,normalize(mat3(viewMatrix)*uHostFarShadowSunDir))>.999;
        nearLegacyMatch=!nearHostMatch && uNearSunParams.x>.5 && dot(directLight.direction,normalize(mat3(viewMatrix)*uNearSunDirection))>.999;
        nearTerrainApplies=nearHostMatch || nearLegacyMatch;
        nearTerrainVis=nearHostMatch
          ? hostFarShadowVisibility(vNearWorld,uNearSunVisFloor)
          : (nearLegacyMatch ? nearLegacyTerrainVisibility() : 1.0);
        nearSlopeMod=mix(1.0,.76+.24*max(dot(normalize(mat3(viewMatrix)*vNearGroundN),directLight.direction),0.0),uNearSlopeStrength);`,
      )
      .replace(
        'directLight.visible && receiveShadow',
        // 防护修正：山影开关关（uNearSunParams.x=0）时**不回退原生阴影**——
        // 原生阴影相机只罩 ±200m，远卡近暗远亮更不均匀（实测关开关暗绿树 0→2699）。
        // 山体遮挡功能本身保留且默认开（用户口径「远卡山体遮挡不能删」）；此处只保证
        // 管理端开关被触及时的落态是「无影」而非「更糟的原生影」。快照未就绪（同为
        // x=0）短暂无影可接受（首烘 ~20ms）。
        'directLight.visible && receiveShadow && uNearSunParams.x>.5 && !nearTerrainApplies',
      )
      .replace(
        'RE_Direct( directLight,',
        'directLight.color*=nearTerrainVis*nearSlopeMod;\nRE_Direct( directLight,',
      )
    const direct =
      'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );'
    // 对每视图先求受光再按覆盖率混合。先归一化混合后的法线会在相反法线间产生突变，
    // 把缓慢移动变成黑闪；透光亦按同一视图法线和已遮挡的光能计算。
    const transmitted = block.replace(
      direct,
      packed
        ? usesStaticLight()
          ? packedDirectLightShader(cullUnused)
          : `for(int nearLightIndex=0;nearLightIndex<3;nearLightIndex++){
${cullUnused ? 'if(nearLightWeights[nearLightIndex]<=0.0)continue;' : ''}
for(int nearSampleIndex=0;nearSampleIndex<8;nearSampleIndex++){
float nearSampleWeight=nearLightWeights[nearLightIndex]*nearDataWeight(nearViewData[nearLightIndex],nearSampleIndex);
if(nearSampleWeight<=0.0)continue;
nearViewLight=directLight;
nearViewLight.color=directLight.color*nearSampleWeight;
vec3 nearSampleNormal=nearViewData[nearLightIndex].normals[nearSampleIndex];
RE_Direct( nearViewLight, geometryPosition, nearSampleNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
float nearCosine=dot(nearSampleNormal,directLight.direction);
float nearConcentration=nearDataConcentration(nearViewData[nearLightIndex],nearSampleIndex);
reflectedLight.directDiffuse+=nearViewLight.color*BRDF_Lambert(material.diffuseContribution)
  *(nearFilteredNdotL(nearCosine,nearConcentration)-max(nearCosine,0.0));
float nearBackSquare=nearFilteredBackSquare(nearCosine,nearConcentration);
reflectedLight.directDiffuse+=nearViewLight.color*BRDF_Lambert(material.diffuseContribution)*uNearTransmissionColor
  * (uNearTransmissionStrength*nearDataTransmission(nearViewData[nearLightIndex],nearSampleIndex))*nearBackSquare;
}
}`
        : `for(int nearLightIndex=0;nearLightIndex<3;nearLightIndex++){
nearViewLight=directLight;
nearViewLight.color=directLight.color*nearLightWeights[nearLightIndex];
RE_Direct( nearViewLight, geometryPosition, nearLightNormals[nearLightIndex], geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
}`,
    )
    lights = lights.slice(0, begin) + transmitted + lights.slice(end)
    // 半球光公式对法线是线性的，使用加权向量，避免重新归一化又引入明暗尖峰。
    lights = lights.replace(
      'getHemisphereLightIrradiance( hemisphereLights[ i ], geometryNormal )',
      'getHemisphereLightIrradiance( hemisphereLights[ i ], nearHemiNormal )',
    )
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_begin>',
      lights,
    )
    applyMountainFogShader(shader, fogSun, renderer)
    material.userData.farCardShader = shader
  }
  registerPrivateGpuTexture(material, fallback)
  material.addEventListener('dispose', () => fallback.dispose())
  return material
}
